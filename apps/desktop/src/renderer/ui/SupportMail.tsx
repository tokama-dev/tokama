// Where a user sends a support id or a report id: one address, and the sentence that keeps the id
// out of public places. A text that names the address shows it as a link that opens the mail app;
// the main process opens only this exact address (see its list of pages the window may open).
import { Fragment } from "react";
import { ExternalLink } from "./ExternalLink.js";

export const SUPPORT_EMAIL = "hello@tokama.dev";
export const SUPPORT_MAIL_HREF = `mailto:${SUPPORT_EMAIL}`;

/** Ends every text that asks for an id. */
export const NOT_PUBLIC = "Do not post it in a public issue.";

/** `text` as plain text, with each `SUPPORT_EMAIL` in it as a link. Nothing else in the text is a link or markup. */
export function SupportMailText({ text }: { readonly text: string }) {
  const parts = text.split(SUPPORT_EMAIL);
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && <ExternalLink href={SUPPORT_MAIL_HREF}>{SUPPORT_EMAIL}</ExternalLink>}
          {part}
        </Fragment>
      ))}
    </>
  );
}
