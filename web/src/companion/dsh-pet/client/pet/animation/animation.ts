// Vendored from PC2005-cloud/dsh-pet 10f6c868b811 (MIT, see LICENSE).
/**
 * 自播动画链：A/B 双缓冲换源、blob 生命周期、点播回执，以及「这一段播完之后该做什么」的判定。
 *
 * 只碰 video 元素与自己的内部状态；React 状态（anim / once / seq / 气泡 / 朝向）不在本模块里改，
 * 需要改的地方以 {@link EndedCue} / {@link FreezeCue} 的形式返回，由组件执行。
 * 必须始终成立：同一时刻只有一个 pending 换源（世代号丢弃迟到的加载），且回执先于任何 return 上报。
 * @module dsh-pet/src/client/pet/animation/animation
 */
import { isEventAnim } from '../../../shared/pickers';
import { decideEndedCue, type EndedCue, type FreezeCue } from './cues';
import type { ReportableStatus } from '../../../shared/playback';
import type { Animations } from '../../../shared/types';
import type { WorkStatusSnapshot } from '../../../shared/work-status';
import { createAssetLoader, type AssetLoader } from './asset-loader';
import { animationAssetUrl } from './assets';
import { thumbExt } from './media';

export type { EndedCue, FreezeCue };

/** 换源失败与打断的原因，落进回执的 `reason` 字段。 */
const REASON_ASSET_LOAD = 'asset-load';
const REASON_PLAY_REJECTED = 'play-rejected';
const REASON_DECODE = 'decode-error';
const REASON_SUPERSEDED = 'superseded';
const REASON_FROZEN = 'frozen';

/** 资源超时（ms）：DSH WebServer 偶发 stalled，超时就丢弃本次换源。 */
const ASSET_FETCH_TIMEOUT_MS = 10_000;
/**
 * A-NAS: the wait after a clip that did not play before the chain tries again (clipFailed), doubled for every
 * clip in a row that did not play, up to the cap, so that a NAS out of reach is not asked again and again.
 */
const FAILED_CLIP_WAIT_MS = 1_000;
const FAILED_CLIP_WAIT_MAX_MS = 30_000;

/** 日志时间戳：与其余宠物日志同一格式，便于对照同一次事件。 */
const stamp = (petId: string): string => new Date().toTimeString().slice(0, 8) + ' pet=' + petId;

/** 挂起的换源：世代号用于丢弃迟到的加载结果。 */
interface PendingSwap {
  vnasClip: boolean;
  anim: string;
  once: boolean;
  gen: number;
  /**
   * A-NAS: the command this switch plays, if any: its answer follows this switch, and a later command for
   * the clip while it loads takes the switch over.
   */
  playbackId: string | null;
  /** A-NAS: whether this switch is the one more try at a clip that did not play. */
  retry: boolean;
  /** A-NAS: whether a command started this switch, rather than taking over one that loaded its clip anyway. */
  commanded: boolean;
}

/** 动画链的依赖：全部用取值函数，避免捕获渲染期的快照。 */
export interface OwnAnimationDeps {
  /** A/B 双缓冲的 A 元素。 */
  videoA: () => HTMLVideoElement | null;
  /** A/B 双缓冲的 B 元素。 */
  videoB: () => HTMLVideoElement | null;
  /** 该宠物的成品配置：素材根、id 与动画池都从它取。 */
  cfg: () => { id: string; assetRoot?: string; assetVersion?: string; animations: Animations; stepReplayMs?: number };
  /** 当前动画名。 */
  currentAnim: () => string;
  /** 工作状态叶子；未启用联动时为空。 */
  workStatus: () => WorkStatusSnapshot | null | undefined;
  /** 当前朝向，决定镜像。 */
  facing: () => 'left' | 'right';
  /** 上报第三方点播的真实状态。 */
  report: (playbackId: string, status: ReportableStatus, reason?: string) => void;
  /** 消费掉点播编号（清 React 状态，避免 effect 再跑一趟）。 */
  clearCuePlayback: () => void;
  /** 新动画已就位：组件在这里补 Q 弹与走位驱动。 */
  onFrontReady: (el: HTMLVideoElement) => void;
  /** 前台播完的判定结果；组件据此改 React 状态。 */
  onEnded: (cue: EndedCue) => void;
  /** 用户是否正按着宠物（拖拽期间不推进动画链）。 */
  isDragging: () => boolean;
  /** 挂载那一刻是否已被锁冻住。 */
  initiallyFrozen: boolean;
  /** A-NAS: whether the page has paused the card (see onReady below); a lock alone does not. */
  paused?: () => boolean;
  /**
   * A-NAS: whether a command was answered before its clip showed, as when its caller stopped waiting for the
   * clip to start (the page's VNAS window, commands.ts). Such a clip does not show (lapsed below).
   */
  settled?: (playbackId: string) => boolean;
  /** 素材加载器；缺省用带超时的默认实现。 */
  loader?: AssetLoader;
}

/** 动画链对外能力。 */
export interface OwnAnimation {
  /** 换源播放；`cuePlaybackId` 非空表示这是一次第三方点播，要回执。 */
  switchTo: (next: string, once: boolean, cuePlaybackId: string | null, vnasClip?: boolean) => void;
  /** 前台播完的判定；回执在这里上报，React 状态由组件按 cue 改。 */
  handleEnded: (event?: Event) => EndedCue;
  /** 把前台的循环关掉并挂上 ended：正在循环的档位动画靠它播完即停。 */
  stopLoopingFront: () => void;
  /** 交接下一次换源要用的完整地址（第三方点播的 url 形态）。 */
  setCueUrl: (url: string) => void;
  /** 冻结/解冻；只做播放控制与回执，气泡与动画选择交给组件。 */
  setFrozen: (next: boolean) => FreezeCue | null;
  /** 当前是否冻结（随机链与自动来源的门禁）。 */
  isFrozen: () => boolean;
  /** 前台元素；进度服务读它。 */
  frontVideo: () => HTMLVideoElement | null;
  /** 正在播的点播编号；自播动画为 `null`。 */
  playingPlayback: () => string | null;
  /** A-NAS: whether a command's clip is loading or playing. */
  commandClip: () => boolean;
  /** A switch waiting for its first frame owns the next clip, even while the previous one is in front. */
  switchPending: () => boolean;
  /** The clip already in front is a VNAS command, work stage or sleep transition/loop. */
  frontRequested: () => boolean;
  /** 卸载清理：中断在途请求、释放 blob，之后不可再用。 */
  dispose: () => void;
}

/**
 * 造动画链。
 *
 * @param deps - 元素、配置与回调。
 * @returns 换源、播完判定、冻结控制与清理。
 */
export function createOwnAnimation(deps: OwnAnimationDeps): OwnAnimation {
  /** 当前前台槽位：0 = A，1 = B。 */
  let front = 0;
  let frontVnasClip = false;
  /** 挂起的换源；`null` = 没有换源在等首帧。 */
  let pending: PendingSwap | null = null;
  /** 换源世代号，只增不减。 */
  let gen = 0;
  /** 待消费的点播地址，一次性取走。 */
  let cueUrl: string | null = null;
  /** 正在播的点播编号。 */
  let playing: string | null = null;
  /** 冻结标志：只挡自动来源，显式指令照常。 */
  let frozen = deps.initiallyFrozen;
  /** 两个槽位各自的 blob 地址，换源时先释放旧的。 */
  const blobUrl: { a: string | null; b: string | null } = { a: null, b: null };
  const loader = deps.loader ?? createAssetLoader(ASSET_FETCH_TIMEOUT_MS);
  /** 挂载标志：卸载后迟到的加载结果直接丢弃。 */
  let mounted = true;
  /** A-NAS: the clips in a row that did not play, and the wait after the last of them (clipFailed). */
  let failures = 0;
  let failedWait: ReturnType<typeof setTimeout> | undefined;
  /** A-NAS: the clip whose wait ended while the card was frozen, waited for again as the freeze ends. */
  let heldFailure: PendingSwap | null = null;

  const slotOf = (index: number): 'a' | 'b' => (index === 0 ? 'a' : 'b');
  const elementOf = (index: number): HTMLVideoElement | null => (index === 0 ? deps.videoA() : deps.videoB());

  const frontVideo = (): HTMLVideoElement | null => elementOf(front);

  /**
   * A-NAS: a switch whose clip will not play: its fetch failed, timed out or got an HTTP error, it did not
   * decode, or the browser would not play it. dsh-pet read its clips from disk, where this hardly happens,
   * and its chain only goes on at a clip's end, so the pet stayed as it was: asleep for good when the clip it
   * wakes with did not come (sleep's loop never ends), or still on a clip that had ended. After a wait
   * (FAILED_CLIP_WAIT_MS) the chain fetches the clip once more, unless it was a command's, which is answered
   * already; if that fails too, it goes on as if the clip had ended, from where the card is: the end held back
   * while it loaded, a looping clip in front, or one that stopped. A clip in front that still plays goes on at
   * its own end. A later switch or a drag leaves it to them. A wait that ends while the card is frozen
   * neither fetches nor goes on, which would be an automatic clip under a lock or a fetch while the page is
   * paused; it starts again as the freeze ends (setFrozen), for whatever the card's resume does not replace.
   */
  const clipFailed = (swap: PendingSwap): void => {
    if (pending?.gen === swap.gen) pending = null;
    failures += 1;
    waitAfterFailure(swap);
  };

  /** A-NAS: the wait after a clip that did not play (clipFailed); held while the card is frozen. */
  const waitAfterFailure = (swap: PendingSwap): void => {
    clearTimeout(failedWait);
    heldFailure = null;
    failedWait = setTimeout(
      () => {
        failedWait = undefined;
        if (!mounted || gen !== swap.gen) return;
        if (frozen) {
          heldFailure = swap;
          return;
        }
        if (swap.playbackId === null && !swap.retry) {
          start(swap.anim, swap.once, null, true, swap.vnasClip);
          return;
        }
        const el = frontVideo();
        if ((el !== null && !el.paused && !el.loop) || deps.isDragging()) return;
        deps.onEnded(nextCue());
      },
      Math.min(FAILED_CLIP_WAIT_MS * 2 ** (failures - 1), FAILED_CLIP_WAIT_MAX_MS),
    );
  };

  /** 上报并清掉「正在播」的编号；`keep` 为真时不清（同一编号继续播）。 */
  const reportOnce = (playbackId: string, status: ReportableStatus, reason?: string): void => {
    if (playing === playbackId) playing = null;
    deps.report(playbackId, status, reason);
  };

  /**
   * A-NAS: a switch whose command was answered while its clip loaded (deps.settled): the clip does not show,
   * so that the pet does what the answer says. A switch the command took over, which was loading the clip
   * anyway, goes on without it. One the command started is dropped, and the chain goes on from the clip in
   * front as after a command's clip that did not play (clipFailed), without the wait.
   */
  const lapsed = (swap: PendingSwap): boolean => {
    if (swap.playbackId === null || deps.settled?.(swap.playbackId) !== true) return false;
    if (!swap.commanded) {
      swap.playbackId = null;
      return false;
    }
    if (pending?.gen === swap.gen) pending = null;
    const el = frontVideo();
    if (frozen || (el !== null && !el.paused && !el.loop) || deps.isDragging()) return true;
    deps.onEnded(nextCue());
    return true;
  };

  /** A-NAS: switchTo, or with `retry` the one more try at a clip that did not play (clipFailed). */
  const start = (next: string, nextOnce: boolean, cuePlaybackId: string | null, retry: boolean, vnasClip: boolean): void => {
    // 一次性消费点播编号：清空会再跑一趟 effect，那一趟落入防重分支。
    if (cuePlaybackId !== null) deps.clearCuePlayback();
    // url 交接位同样一次性取走，且必须早于任何 return：否则防重分支提前返回时，
    // 它会留到下一次普通换源，把那个动画误播成这个地址。
    const cfg = deps.cfg();
    const url = cueUrl;
    cueUrl = null;
    if (next === '') return;
    if (pending !== null && pending.anim === next && pending.once === nextOnce) {
      pending.vnasClip = vnasClip;
      // A-NAS: the command takes over the switch already loading its clip, and is answered as that clip
      // goes: playing once it shows and ended at its end. dsh-pet answered playing here, before the clip
      // showed, and the switch, carrying no command, then answered the command cancelled when it showed.
      // A command the switch carried is cut short by this one, as when another switch takes over.
      if (cuePlaybackId !== null && pending.playbackId !== cuePlaybackId) {
        if (pending.playbackId !== null) deps.report(pending.playbackId, 'cancelled', REASON_SUPERSEDED);
        pending.playbackId = cuePlaybackId;
      }
      return;
    }
    // A-NAS: dsh-pet's trace lines only in a development build (the desktop's console stays quiet).
    if (import.meta.env.DEV && isEventAnim(cfg.animations.events, next)) {
      console.log('[dsh-pet] ' + stamp(cfg.id) + ' switch ' + next + ' once=' + nextOnce);
    }
    // A-NAS: a command whose clip is still loading is cut short now, as one that shows is when the next clip
    // does; it was left to its caller's wait.
    if (pending?.playbackId != null && pending.playbackId !== cuePlaybackId)
      deps.report(pending.playbackId, 'cancelled', REASON_SUPERSEDED);
    const swapGen = (gen += 1);
    const swap: PendingSwap = {
      anim: next,
      vnasClip,
      once: nextOnce,
      gen: swapGen,
      playbackId: cuePlaybackId,
      retry,
      commanded: cuePlaybackId !== null,
    };
    pending = swap;
    // A-NAS: a switch takes over from the wait after a clip that did not play.
    clearTimeout(failedWait);
    failedWait = undefined;
    heldFailure = null;
    const targetIndex = front === 0 ? 1 : 0;
    const el = elementOf(targetIndex);
    if (el === null) return;
    el.loop = !nextOnce;
    el.muted = true;
    el.autoplay = true;
    el.playsInline = true;
    el.onended = nextOnce ? (event: Event) => deps.onEnded(handleEnded(event)) : null;
    // A-NAS: the clip this switch put in the element; until it is there, the element may still load the
    // one an earlier switch to the same element put in.
    let ownUrl: string | null = null;
    // 元素级解码失败只补一条回执，不改播放控制；换源时与 onended 一起清掉。
    // A-NAS: and the chain goes on without the clip, still loading or in front (clipFailed). An error of the
    // clip an earlier switch put in the element, still loading when this switch took the element over, is not
    // this switch's: its own clip goes in once fetched, as onReady skips the earlier clip's first frame.
    el.onerror = () => {
      if (pending?.gen === swapGen && el.src !== ownUrl) return;
      if (swap.playbackId !== null) reportOnce(swap.playbackId, 'failed', REASON_DECODE);
      if (pending?.gen === swapGen || (gen === swapGen && el.classList.contains('is-front'))) clipFailed(swap);
    };
    // fetch + blob 一次拿全文件，绕开 video 流式加载在 DSH WebServer 上偶发的 stalled。
    const assetUrl = animationAssetUrl({
      cueUrl: url,
      assetRoot: cfg.assetRoot ?? '',
      id: cfg.id,
      anim: next,
      ext: thumbExt(),
      assetVersion: cfg.assetVersion,
    });
    loader.load(assetUrl, {
      onObjectUrl: (objectUrl) => {
        if (!mounted) {
          loader.release(objectUrl); // 已卸载：不留无人回收的地址。
          return;
        }
        if (pending?.gen !== swapGen) {
          loader.release(objectUrl); // 已被更新的切换覆盖：本次加载作废。
          return;
        }
        // A-NAS: a command answered while its clip was fetched: the clip does not go in.
        if (lapsed(swap)) {
          loader.release(objectUrl);
          return;
        }
        const slot = slotOf(targetIndex);
        const previous = blobUrl[slot];
        if (previous !== null) loader.release(previous);
        blobUrl[slot] = objectUrl;
        ownUrl = objectUrl;
        el.src = objectUrl;
        el.load();
      },
      onError: (error) => {
        if (!mounted) return; // 卸载后的 abort：静默。
        if (pending?.gen !== swapGen) return; // 已被更新的切换覆盖。
        if (swap.playbackId !== null) reportOnce(swap.playbackId, 'failed', REASON_ASSET_LOAD);
        console.warn(
          '[dsh-pet] 素材加载失败 pet=' +
            cfg.id +
            ' anim=' +
            next +
            '：' +
            (error instanceof Error ? error.message : String(error)) +
            '（已释放本次切换）',
        );
        // 释放挂起的换源，避免后续点击困在防重循环里。
        // A-NAS: and the chain goes on without the clip (clipFailed).
        clipFailed(swap);
      },
    });
    const onReady = (): void => {
      // A-NAS: the earlier switch's clip loading is not this one: keep waiting for this one's, or a
      // command's animation would be answered with that clip's end and never show.
      if (pending?.gen === swapGen && el.src !== ownUrl) return;
      el.removeEventListener('loadeddata', onReady);
      if (pending?.gen !== swapGen) return;
      // A-NAS: nor one answered while it decoded.
      if (lapsed(swap)) {
        el.pause();
        return;
      }
      // A-NAS: the command the switch plays now, which may have taken it over while it loaded.
      const command = swap.playbackId;
      const outgoing = elementOf(front);
      el.classList.add('is-front');
      if (outgoing !== null && outgoing !== el) {
        outgoing.classList.remove('is-front');
        // 降级为背景的视频若继续播完，残留的 onended 会掐断当前前台动画：清 handler 并停播。
        outgoing.onended = null;
        outgoing.onerror = null;
        outgoing.pause();
        // 被换下的点播若没播完，如实回 cancelled（补的是点击、拖拽这类非点播打断）。
        if (playing !== null && playing !== command) reportOnce(playing, 'cancelled', REASON_SUPERSEDED);
      }
      front = front === 0 ? 1 : 0;
      pending = null;
      playing = command;
      frontVnasClip = swap.vnasClip;
      el.style.transform = deps.facing() === 'right' ? 'scaleX(-1)' : '';
      // A-NAS: a switch that began before the page paused the card and finished loading during the
      // pause goes in front without playing (autoplay included), or a looping clip would decode for the
      // whole pause; the resume plays the frame in front (runtime.ts onResumed). A command it carried is
      // cut short by the freeze, as setFrozen reports one. Neither the squash nor a walk starts: both run
      // frame loops, and the freeze already stopped the walk. Under a lock alone it plays as before,
      // since a lock lets explicit commands through.
      if (deps.paused?.() === true) {
        el.pause();
        if (command !== null) reportOnce(command, 'cancelled', REASON_FROZEN);
        return;
      }
      el.play()
        .then(() => {
          // 只有 play() 兑现才代表确实开始出画，loadeddata 只代表可解码。
          if (command !== null) deps.report(command, 'playing');
          // A-NAS: a clip played: the next one that does not is tried again after the shortest wait.
          if (gen === swapGen) failures = 0;
        })
        .catch(() => {
          if (command !== null) reportOnce(command, 'failed', REASON_PLAY_REJECTED);
          // A-NAS: a clip that will not play holds its first frame: the chain goes on without it, unless a
          // freeze paused it meanwhile or a later switch took over.
          if (mounted && gen === swapGen && !frozen) clipFailed(swap);
        });
      deps.onFrontReady(el);
    };
    el.addEventListener('loadeddata', onReady);
  };

  const handleEnded = (event?: Event): EndedCue => {
    // 只认前台元素的 ended：后台即便有残留事件也丢弃，防止掐断当前动画。
    const endedOn = event === undefined ? null : (event.currentTarget as HTMLVideoElement | null);
    if (endedOn !== null && !endedOn.classList.contains('is-front')) return { kind: 'ignore' };
    // 回执放在拖拽守卫之前：「播完」是既成事实，不该受动画链推进逻辑影响。
    const done = playing;
    if (done !== null) {
      playing = null; // 先清再上报，后续换源不会把它当成被打断。
      deps.report(done, 'ended');
    }
    if (deps.isDragging()) return { kind: 'ignore' };
    // 冻结时不推进：下面每条分支都会按当前工作状态换源，effect 的门禁拦不住。
    if (frozen) return { kind: 'ignore' };
    // A-NAS: while a switch loads, the clip in front is on its way out, and moving the chain on its end would
    // replace the switch's clip before it shows (the curtsy asked for as a turn stops, when the step's clip
    // ends as it loads). The switch's clip takes over once loaded; if it fails, the chain goes on from this
    // end, which left the clip in front stopped (clipFailed).
    if (pending !== null) return { kind: 'ignore' };
    return nextCue();
  };

  /** A-NAS: what comes after the current clip, as dsh-pet decided it at a clip's end (handleEnded). */
  const nextCue = (): EndedCue => {
    const cue = decideEndedCue({
      animations: deps.cfg().animations,
      current: deps.currentAnim(),
      workState: deps.workStatus()?.state,
      // A-NAS: the clip the step asks for.
      workAnim: deps.workStatus()?.anim ?? null,
      // A-NAS: which holds its last frame when the page asks for that.
      holdSteps: deps.cfg().stepReplayMs !== undefined,
    });
    const petId = deps.cfg().id;
    // A-NAS: dsh-pet's trace lines only in a development build.
    if (!import.meta.env.DEV) {
      // nothing to trace
    } else if (cue.kind === 'work-rotate') {
      console.log('[dsh-pet] ' + stamp(petId) + ' workStatus 档内轮换: ' + deps.currentAnim() + ' -> ' + cue.anim);
    } else if (cue.kind === 'work-replay') {
      console.log('[dsh-pet] ' + stamp(petId) + ' workStatus 循环续播: ' + deps.currentAnim());
    } else if (cue.kind === 'event-done') {
      console.log('[dsh-pet] ' + stamp(petId) + ' 事件动画播完 ended anim=' + deps.currentAnim());
    }
    return cue;
  };

  const switchTo = (next: string, nextOnce: boolean, cuePlaybackId: string | null, vnasClip = false): void =>
    start(next, nextOnce, cuePlaybackId, false, vnasClip);

  return {
    switchTo,
    handleEnded,
    stopLoopingFront: () => {
      const el = frontVideo();
      if (el === null) return;
      el.loop = false;
      el.onended = (event: Event) => deps.onEnded(handleEnded(event));
      // A-NAS: a step's clip held at its last frame (work-hold) has ended already and ends no more: the chain
      // goes on from it now, as at its end.
      if (el.ended && pending === null)
        queueMicrotask(() => {
          if (frontVideo() === el && el.ended && pending === null) deps.onEnded(handleEnded());
        });
    },
    setCueUrl: (url) => {
      cueUrl = url;
    },
    setFrozen: (next) => {
      if (frozen === next) return null;
      frozen = next;
      if (next) {
        frontVideo()?.pause();
        // 冻结打断了正在播的点播：解冻不会接回来，所以是 cancelled 而不是暂停。
        if (playing !== null) reportOnce(playing, 'cancelled', REASON_FROZEN);
        return { kind: 'frozen' };
      }
      // A-NAS: the wait held by the freeze starts again; a clip the card's resume picks takes over from it.
      const held = heldFailure;
      heldFailure = null;
      if (held !== null && gen === held.gen) waitAfterFailure(held);
      return { kind: 'resumed' };
    },
    isFrozen: () => frozen,
    frontVideo,
    frontRequested: () => frontVnasClip || playing !== null,
    switchPending: () => pending !== null,
    playingPlayback: () => playing,
    commandClip: () => playing !== null || (pending !== null && pending.playbackId !== null),
    dispose: () => {
      mounted = false;
      clearTimeout(failedWait);
      loader.abortAll();
      if (blobUrl.a !== null) loader.release(blobUrl.a);
      if (blobUrl.b !== null) loader.release(blobUrl.b);
      blobUrl.a = null;
      blobUrl.b = null;
    },
  };
}
