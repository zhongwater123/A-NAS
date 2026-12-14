import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";

import feedbackStyles from "../ui/feedback.module.css";
import { getMemorySettings, type PhotoLibrary, setMemoryReminders } from "./api";
import { type Caller, libraryName, messageOf } from "./model";
import styles from "./photos.module.css";

// What local AI does with a library's photos, switched per library: people
// and pets (docs/architecture/photo-people.md) and the text in photos
// (docs/architecture/photo-ocr.md), and memories
// (docs/architecture/photo-memories.md), whether they may go on the public
// screens, and whether the library tries the memories still waiting for
// their owner review. The owner of a private library decides, an
// administrator for the shared one. Below them, each member's own: the
// memories' reminder.
export type AISwitch = "people" | "texts" | "memories" | "publicScreens" | "memoryTrial";

const switches: Array<{ name: AISwitch; label: string; text: string }> = [
  { name: "people", label: "人物与宠物", text: "认出反复出现的人、猫和狗" },
  { name: "texts", label: "照片中的文字", text: "读出证件、票据和截图上的文字，可以按文字搜索" },
  { name: "memories", label: "回忆", text: "每天早上从往年的照片里挑出几段，放在 AI 聚合最上面" },
  {
    name: "publicScreens",
    label: "回忆上公共屏",
    text: "回忆可以出现在水墨屏和桌宠上，进屋的人都看得到；人物回忆不上屏，早上不放有人脸的照片",
  },
  {
    name: "memoryTrial",
    label: "试用未评审的回忆",
    text: "人物与宠物、主题的回忆，共享图库还有宝宝的月龄回忆；还在评审，可能挑得不准",
  },
];

// Off unless turned on: the public screens are for whoever is in the room,
// the memories on trial for whoever wants to try them.
const isOn = (library: PhotoLibrary, name: AISwitch) =>
  name === "publicScreens" || name === "memoryTrial" ? library[name] === true : library[name] !== false;

// Reminders is the member's own switch of the memories' reminder on the desktop.
function Reminders() {
  const [on, setOn] = useState<boolean>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    getMemorySettings().then(
      (settings) => {
        if (live) setOn(settings.reminders);
      },
      (caught) => {
        if (live) setError(messageOf(caught));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const flip = (next: boolean) => {
    setOn(next);
    setError("");
    setMemoryReminders(next).then(
      (settings) => setOn(settings.reminders),
      (caught) => {
        setOn(!next);
        setError(messageOf(caught));
      },
    );
  };
  return (
    <section className={styles.phSwitchList} aria-label="我的回忆提醒">
      <h4 className={styles.phSwitchHead}>
        我自己的
        <small>只对你生效</small>
      </h4>
      <div className={styles.phSwitchRow}>
        <span>
          <strong>回忆提醒</strong>
          <small>{error || "白天偶尔在桌面提醒一段今天的回忆，一周最多两次"}</small>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={on === true}
          aria-label="回忆提醒"
          disabled={on === undefined}
          className={`${styles.phSwitch}${on ? ` ${styles.on}` : ""}`}
          onClick={() => flip(!on)}
        >
          <span />
        </button>
      </div>
    </section>
  );
}

export function AISettings({
  caller,
  onSet,
  onClose,
}: {
  caller: Caller;
  onSet: (library: PhotoLibrary, name: AISwitch, on: boolean) => void;
  onClose: () => void;
}) {
  const libraries = caller.libraries.filter((library) => !library.viewing);
  const content = useRef<HTMLDivElement>(null);
  return (
    <Dialog.Root open modal={false} onOpenChange={(open) => !open && onClose()}>
      <div
        className={feedbackStyles.phDialogBackdrop}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <Dialog.Content
          className={`${feedbackStyles.phDialog} ${styles.phAiSettings}`}
          ref={content}
          aria-describedby={undefined}
          onInteractOutside={(event) => event.preventDefault()}
          // Escape in a dialog opened over this one, such as the question
          // before switching off, leaves this one open.
          onEscapeKeyDown={(event) => {
            const target = event.target as Node;
            if (target !== document.body && !content.current?.contains(target)) event.preventDefault();
          }}
        >
          <header>
            <Dialog.Title asChild>
              <h3>本地 AI 设置</h3>
            </Dialog.Title>
            <small>识别都在这台 NAS 上进行，每个图库分别设置</small>
            <Dialog.Close className={feedbackStyles.phDialogClose} aria-label="关闭">
              <X />
            </Dialog.Close>
          </header>
          {libraries.map((library) => {
            const name = libraryName(caller, library);
            return (
              <section className={styles.phSwitchList} key={library.id} aria-label={name}>
                <h4 className={styles.phSwitchHead}>
                  {name}
                  {!library.canSetPeople && <small>由管理员设置</small>}
                </h4>
                {switches.map((item) => {
                  const on = isOn(library, item.name);
                  return (
                    <div className={styles.phSwitchRow} key={item.name}>
                      <span>
                        <strong>{item.label}</strong>
                        <small>{item.text}</small>
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={on}
                        aria-label={`${name}的${item.label}`}
                        disabled={!library.canSetPeople}
                        className={`${styles.phSwitch}${on ? ` ${styles.on}` : ""}`}
                        onClick={() => onSet(library, item.name, !on)}
                      >
                        <span />
                      </button>
                    </div>
                  );
                })}
              </section>
            );
          })}
          <Reminders />
          <p className={styles.phAiSettingsNote}>
            关闭人物与宠物会删除识别出的人脸与宠物，起的名字和做过的更正保留；关闭照片中的文字会删除读出的文字，更正和修改记录保留。重新开启后随识别结果回来。关闭回忆会删除已挑好的回忆和看过的记录，隐藏、少推、喜欢的选择和存成的相册保留，重新开启后过几分钟重新挑选。打开或关闭试用后，过几分钟按新设置重新挑今天的回忆；关闭试用不删除什么，这几类回忆只是不再出现。
          </p>
        </Dialog.Content>
      </div>
    </Dialog.Root>
  );
}
