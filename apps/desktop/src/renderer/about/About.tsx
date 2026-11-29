// The About view: what this build is, the product site, the build facts and the licences. All
// text renders as text. The only link that opens is the product site; the window sends it to the
// system browser and follows no other.
import { useEffect, useRef, useState } from "react";
import type { AboutInfo, ConnectionState, TokamaBridge, WhatsNewInfo } from "../../shared/bridge.js";
import { buildRows } from "../../shared/build-info.js";
import { brand } from "../brand/index.js";
import { notices as noticesFor } from "./notices.js";
import { Button } from "../ui/Button.js";
import { CopyButton } from "../ui/CopyButton.js";
import { useUpdate } from "../update/useUpdate.js";
import { WhatsNewHistory } from "../whatsnew/WhatsNewHistory.js";
import { Updates } from "./Updates.js";

/** The product site. The window opens this one address in the system browser; no other link is followed. */
export const WEBSITE_URL = "https://tokama.dev";

const CALL_LABEL = "Play the Tokay call";
/** How long "Playing" stays beside the wordmark. */
const CALL_MS = 1_800;

export interface AboutProps {
  readonly bridge: TokamaBridge;
  readonly connection: ConnectionState["status"];
  readonly onClose: () => void;
  /** The release notes for What's new: `"failed"` when they could not be read, undefined while they load. */
  readonly whatsNew?: WhatsNewInfo | "failed" | undefined;
  /** The release note whose row starts open, when About was opened from the card or the chip. */
  readonly openVersion?: string | undefined;
  /** Items running now: they keep Restart now off. */
  readonly running?: number;
  /** A fixed time for tests; otherwise the clock. */
  readonly now?: number;
}

export function About({ bridge, connection, onClose, whatsNew, openVersion, running = 0, now = Date.now() }: AboutProps) {
  const update = useUpdate(bridge);
  const [info, setInfo] = useState<AboutInfo | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [folderError, setFolderError] = useState<string | undefined>(undefined);
  const [noticesError, setNoticesError] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    let live = true;
    bridge.getAboutInfo().then((next) => live && setInfo(next), () => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [bridge]);

  // The mark plays the call of the Tokay when pressed, whatever the notification settings say.
  const [calling, setCalling] = useState(false);
  const callTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(callTimer.current), []);
  const callTokay = () => {
    void bridge.playSound("tokayCall", "tokama").catch(() => undefined);
    setCalling(true);
    clearTimeout(callTimer.current);
    callTimer.current = setTimeout(() => setCalling(false), CALL_MS);
  };

  const notices = noticesFor(info?.runtime.electron ?? "unknown");
  const toggle = (id: string) => setOpen((now) => {
    const next = new Set(now);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const showNotices = async () => {
    const result = await bridge.openNotices().catch(() => ({ ok: false as const, message: "The licence texts could not be opened." }));
    setNoticesError(result.ok ? undefined : result.message);
  };
  const showFolder = async () => {
    const result = await bridge.showDataFolder().catch(() => ({ ok: false as const, message: "The folder could not be opened." }));
    setFolderError(result.ok ? undefined : result.message);
  };

  return (
    <main className="main about" aria-label="About">
      <header className="main-header">
        <h1>About</h1>
        <Button variant="link" className="about-back" onClick={onClose}>
          Back to work
        </Button>
      </header>
      <div className="about-body">
        <div className="about-column">
          <section className="about-id" aria-label={brand.name}>
            <div className="about-logo">
              <Button variant="plain" className="about-call" aria-label={CALL_LABEL} title={CALL_LABEL} data-playing={calling || undefined} onClick={callTokay}>
                <img src={brand.iconUrl} alt="" width={120} height={120} />
              </Button>
              <img className="about-wordmark" src={brand.wordmarkUrl} alt={brand.name} height={28} />
              <span className="about-calling" aria-live="polite" data-playing={calling || undefined}>
                {calling ? "♪ Playing" : ""}
              </span>
            </div>
            <p className="about-aka">
              <span>
                Tokama · say <em>to-KA-ma</em>
              </span>
              <span>Named after the Tokay gecko and the Agama lizard.</span>
            </p>
            <p className="about-version">
              Version <span className="mono">{info?.app.version ?? "…"}</span>
              {info === undefined ? null : (
                <>
                  <span aria-hidden="true" className="about-dot">·</span>
                  <span>{info.platform}</span>
                </>
              )}
            </p>
            <p className="about-lead">Agent workbench for engineers. Tokama runs AI coding agents on your repos, one step at a time, following workflows you write. You approve what matters.</p>
            <p className="about-links">
              <a href={WEBSITE_URL} target="_blank" rel="noreferrer noopener" className="about-link">
                tokama.dev<span aria-hidden="true">↗</span>{/* status-guard: not a status, an outside link */}
              </a>
              <span className="about-soft">
                Open source under the <a href="#licence" className="about-licence-link">Apache License 2.0</a>
              </span>
            </p>
          </section>

          <Updates bridge={bridge} state={update} version={info?.app.version} running={running} now={now} />

          <WhatsNewHistory info={whatsNew} openVersion={openVersion} siteUrl={WEBSITE_URL} />

          <section aria-labelledby="about-build" className="about-section">
            <div className="about-section-head">
              <h2 id="about-build" className="about-heading">Build</h2>
              <CopyButton variant="link" className="about-action about-copy" label="Copy build info" disabled={info === undefined} copy={() => bridge.copyBuildInfo()} />
            </div>
            {info === undefined ? (
              <p className="about-soft">{failed ? "The build info could not be read." : "Reading the build info…"}</p>
            ) : (
              <dl className="about-rows">
                {buildRows(info, connection).map(([label, value]) => (
                  <div key={label} className="about-row">
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                    {label === "Data folder" ? (
                      <Button variant="link" className="about-action" onClick={() => void showFolder()}>
                        {info.platform.startsWith("macOS") ? "Show in Finder" : "Show in file manager"}
                      </Button>
                    ) : (
                      <span />
                    )}
                  </div>
                ))}
              </dl>
            )}
            {folderError === undefined ? null : <p role="alert" className="about-error">{folderError}</p>}
          </section>

          <section aria-labelledby="about-notices" className="about-section">
            <div className="about-section-head">
              <h2 id="about-notices" className="about-heading">Third-party notices</h2>
              <span className="about-count">{notices.length}</span>
              <Button variant="link" className="about-action" onClick={() => void showNotices()}>
                Open full licence texts
              </Button>
            </div>
            {noticesError === undefined ? null : <p role="alert" className="about-error">{noticesError}</p>}
            <ul className="about-notices">
              {notices.map((notice) => {
                const expanded = open.has(notice.id);
                return (
                  <li key={notice.id} className="about-notice">
                    <Button variant="plain" className="about-notice-head" aria-expanded={expanded} onClick={() => toggle(notice.id)}>
                      <span aria-hidden="true" className="about-chev">{expanded ? "▾" : "▸"}</span>
                      <span className="about-notice-name">
                        <span className="about-notice-title">{notice.name}</span>
                        <span className="about-notice-version">{notice.version}</span>
                        <span className="about-notice-role">{notice.role}</span>
                      </span>
                      <span className="about-notice-licence">{notice.licence}</span>
                    </Button>
                    {expanded ? (
                      <div className="about-notice-body">
                        <p>{notice.text}</p>
                        <span className="about-notice-copy">{notice.copyright}</span>
                        <span className="about-notice-site">{notice.site}</span>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <p className="about-soft">Claude and the Claude logo are trademarks of Anthropic. The OpenAI logo is a trademark of OpenAI. The Apache-2.0 licence does not license these marks.</p>
          </section>

          <section id="licence" aria-label="Licence" className="about-foot">
            <span>Tokama · Apache License 2.0</span>
          </section>
        </div>
      </div>
    </main>
  );
}
