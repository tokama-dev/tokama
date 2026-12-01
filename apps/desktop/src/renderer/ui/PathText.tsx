// A path as text that wraps after a "/" when the line is too narrow, so a long path breaks between
// its parts and not in the middle of a name. The text itself is unchanged: copying it gives the path.
import { Fragment } from "react";

export function PathText({ path }: { readonly path: string }) {
  const parts = path.split("/");
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index < parts.length - 1 ? `${part}/` : part}
          {index < parts.length - 1 && <wbr />}
        </Fragment>
      ))}
    </>
  );
}
