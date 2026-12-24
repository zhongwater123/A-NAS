import { useQuery } from "@tanstack/react-query";
import { UserRound } from "lucide-react";
import { type FormEvent, useState } from "react";

import { errorText } from "../api/errorMessages";
import { type CloakAddress, type CloakProfileFields, profileConsent, readProfile, saveProfile } from "../cloak/api";
import { useLocalQueryClient } from "../ui/useLocalQueryClient";
import { useDebounced } from "./logs/common";
import { Banner, Field, IconTile, Modal, Segmented } from "./parts";
import styles from "./settings.module.css";

// What a profile is for: a new one is the member's own or a minor's they look after; an
// existing one is edited in place.
export type ProfileTarget = { who: "self" | "child" } | { id: string; minor: boolean };

const blankAddress: CloakAddress = { line: "", city: "", state: "", zip: "", from: "", to: "" };

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

// ProfileDialog is where the member fills in a cloak profile (docs/architecture/cloak.md#档案在设置页填):
// their own, or a minor's they look after. It goes straight to the device, never through VNAS, whose
// model is in the cloud. The consent for it sits in the form: the device words it for the name and
// state, and ticking it and saving is the consent the ledger records.
export function ProfileDialog({
  target,
  minors,
  onClose,
  onSaved,
}: {
  target: ProfileTarget;
  // minors says a new profile may be a minor's; the first trial makes none.
  minors: boolean;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const id = "id" in target ? target.id : undefined;
  const [who, setWho] = useState<"self" | "child">("id" in target ? (target.minor ? "child" : "self") : target.who);
  const [name, setName] = useState("");
  const [state, setState] = useState("");
  const [formerNames, setFormerNames] = useState("");
  const [phones, setPhones] = useState("");
  const [emails, setEmails] = useState("");
  const [addresses, setAddresses] = useState<CloakAddress[]>([]);
  const [filled, setFilled] = useState(id === undefined);
  const loading = !filled;
  const [agreedTo, setAgreedTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Read once: reading again would write over what the member is typing.
  const cache = useLocalQueryClient();
  const once = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false };
  const reading = useQuery(
    {
      queryKey: ["cloak-profile", id],
      queryFn: ({ signal }) => readProfile(id ?? "", signal),
      enabled: Boolean(id),
      ...once,
    },
    cache,
  );
  const profile = reading.data;
  // Filled in while rendering, once, so the form never shows without what was read.
  if (profile && !filled) {
    setFilled(true);
    setName(profile.name);
    setState(profile.state);
    setFormerNames(profile.formerNames.join("\n"));
    setPhones(profile.phones.join("\n"));
    setEmails(profile.emails.join("\n"));
    setAddresses(profile.addresses.map((address) => ({ ...blankAddress, ...address })));
  }

  const fields = (): CloakProfileFields => ({
    ...(id ? { profile: id } : { who }),
    name: name.trim(),
    state: state.trim().toUpperCase(),
    formerNames: lines(formerNames),
    phones: lines(phones),
    emails: lines(emails),
    addresses: addresses
      .map((address) => ({ ...address, state: address.state.trim().toUpperCase() }))
      .filter((address) => address.line?.trim() || address.city.trim()),
  });

  // The consent and the tick are for the name and state they were given for (key): changing
  // either takes both away until the device words the consent again.
  const ready = !loading && name.trim() !== "" && /^[A-Za-z]{2}$/.test(state.trim());
  const key = ready ? JSON.stringify([id, who, name.trim(), state.trim().toUpperCase()]) : "";
  const settled = useDebounced(key);
  const wording = useQuery(
    {
      queryKey: ["cloak-consent", settled],
      queryFn: () => {
        const [, whose, wordedName, wordedState] = JSON.parse(settled) as [string, "self" | "child", string, string];
        return profileConsent({ ...(id ? { profile: id } : { who: whose }), name: wordedName, state: wordedState });
      },
      enabled: settled !== "",
      ...once,
    },
    cache,
  );
  const consent = (key === settled && wording.data) || "";
  const agreed = consent !== "" && agreedTo === key;
  const unread = reading.error ?? (key === settled ? wording.error : null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!consent || !agreed) return;
    setBusy(true);
    setError("");
    try {
      const saved = await saveProfile({ ...fields(), consent });
      onSaved(saved.name);
    } catch (caught) {
      setError(errorText(caught, "cloak"));
      setBusy(false);
    }
  };
  const setAddress = (index: number, change: Partial<CloakAddress>) =>
    setAddresses(addresses.map((address, at) => (at === index ? { ...address, ...change } : address)));

  const title = id ? "修改档案" : who === "child" ? "添加孩子的档案" : "填写我的档案";
  return (
    <Modal title={title} icon={<IconTile tone="accent" icon={UserRound} size="lg" />} busy={busy} onClose={onClose}>
      {/* The profile never reaches VNAS's model, so VNAS neither reads this form nor fills it in,
          and no picture of the page shows what its fields hold. */}
      <form
        className={styles.setDialogForm}
        aria-label={title}
        autoComplete="off"
        data-vnas-private="隐形斗篷的档案"
        onSubmit={submit}
      >
        <p className={styles.setDisclosure}>
          档案存在这台 NAS 上，只有你{who === "child" ? "和孩子的其他监护人" : ""}看得到，不经过 VNAS。
          删除信里只写姓名、所在州和回信地址。
        </p>
        {!id && minors && (
          <Field label="这份档案是谁的" group>
            <Segmented
              label="这份档案是谁的"
              value={who}
              choices={[
                { value: "self", label: "我自己" },
                { value: "child", label: "我代管的孩子（未成年）" },
              ]}
              onChange={setWho}
            />
          </Field>
        )}
        <Field label="姓名" hint="现在用的英文全名，和经纪商那里登记的一样">
          <input
            className={styles.setInput}
            data-picture-blank=""
            name="name"
            required
            maxLength={200}
            disabled={loading}
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoFocus
          />
        </Field>
        <Field label="现在住的州" hint="两个字母，如 TX、NY、CA">
          <input
            className={styles.setInput}
            data-picture-blank=""
            name="state"
            required
            maxLength={2}
            pattern="[A-Za-z]{2}"
            disabled={loading}
            value={state}
            onChange={(event) => setState(event.target.value)}
          />
        </Field>
        <details className={styles.setPackages}>
          <summary>曾用名、住过的地址、电话、邮箱（可不填）</summary>
          <p className={styles.setDisclosure}>第一期的信里用不到，以后体检才用。</p>
          <Field label="曾用名" hint="一行一个">
            <textarea
              className={styles.setInput}
              data-picture-blank=""
              rows={2}
              value={formerNames}
              onChange={(event) => setFormerNames(event.target.value)}
            />
          </Field>
          {addresses.map((address, index) => (
            <fieldset key={index} className={styles.setField} aria-label={`第 ${index + 1} 个地址`}>
              <Field label="街道">
                <input
                  className={styles.setInput}
                  data-picture-blank=""
                  value={address.line}
                  onChange={(event) => setAddress(index, { line: event.target.value })}
                />
              </Field>
              <Field label="城市">
                <input
                  className={styles.setInput}
                  data-picture-blank=""
                  value={address.city}
                  onChange={(event) => setAddress(index, { city: event.target.value })}
                />
              </Field>
              <Field label="州">
                <input
                  className={styles.setInput}
                  data-picture-blank=""
                  maxLength={2}
                  value={address.state}
                  onChange={(event) => setAddress(index, { state: event.target.value })}
                />
              </Field>
              <Field label="邮编">
                <input
                  className={styles.setInput}
                  data-picture-blank=""
                  maxLength={10}
                  value={address.zip}
                  onChange={(event) => setAddress(index, { zip: event.target.value })}
                />
              </Field>
              <Field label="从" hint="2019 或 2019-06">
                <input
                  className={styles.setInput}
                  data-picture-blank=""
                  maxLength={7}
                  value={address.from}
                  onChange={(event) => setAddress(index, { from: event.target.value })}
                />
              </Field>
              <Field label="到" hint="现在还住就不填">
                <input
                  className={styles.setInput}
                  data-picture-blank=""
                  maxLength={7}
                  value={address.to}
                  onChange={(event) => setAddress(index, { to: event.target.value })}
                />
              </Field>
              <button
                type="button"
                className={styles.setBtn}
                onClick={() => setAddresses(addresses.filter((_, at) => at !== index))}
              >
                去掉这个地址
              </button>
            </fieldset>
          ))}
          <button type="button" className={styles.setBtn} onClick={() => setAddresses([...addresses, blankAddress])}>
            添加一个地址
          </button>
          <Field label="电话" hint="一行一个">
            <textarea
              className={styles.setInput}
              data-picture-blank=""
              rows={2}
              value={phones}
              onChange={(event) => setPhones(event.target.value)}
            />
          </Field>
          <Field label="邮箱" hint="一行一个">
            <textarea
              className={styles.setInput}
              data-picture-blank=""
              rows={2}
              value={emails}
              onChange={(event) => setEmails(event.target.value)}
            />
          </Field>
        </details>
        {consent && (
          <>
            <p className={styles.setDisclosure} data-picture-blank="">
              {consent}
            </p>
            <label className={styles.setConsent}>
              <input
                type="checkbox"
                checked={agreed}
                onChange={(event) => setAgreedTo(event.target.checked ? key : "")}
              />
              <span>我已读过上面这段，同意</span>
            </label>
          </>
        )}
        {(error || unread) && <Banner tone="error">{error || errorText(unread, "cloak")}</Banner>}
        <footer>
          <button type="button" className={styles.setBtn} onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className={`${styles.setBtn} primary`} disabled={busy || !consent || !agreed}>
            {busy ? "正在保存…" : "同意并保存"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
