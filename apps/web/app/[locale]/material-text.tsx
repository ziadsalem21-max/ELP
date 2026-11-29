import { Fragment, type ReactNode } from "react";

/**
 * Renders teacher notes. Plain text only: **bold**, "- " bullet lists, "1. " numbered lists, blank line = new paragraph.
 * Everything becomes React elements and text nodes, never HTML, so markup typed into a note is shown literally.
 */
function inline(text: string): ReactNode[] {
  return text.split(/\*\*(.+?)\*\*/g).map((part, index) => index % 2 ? <strong key={index}>{part}</strong> : <Fragment key={index}>{part}</Fragment>);
}

const bullet = /^\s*[-*•]\s+/;
const numbered = /^\s*\d{1,3}[.)]\s+/;

export function NoteText({ text, lang }: { text: string; lang: "en" | "ar" }) {
  const blocks = text.replace(/\r\n?/g, "\n").split(/\n{2,}/).map((block) => block.split("\n").filter((line) => line.trim() !== "")).filter((lines) => lines.length);
  return (
    <div className="note-text" lang={lang} dir={lang === "ar" ? "rtl" : "ltr"}>
      {blocks.map((lines, index) => {
        if (lines.every((line) => bullet.test(line))) {
          return <ul key={index}>{lines.map((line, i) => <li key={i}>{inline(line.replace(bullet, ""))}</li>)}</ul>;
        }
        if (lines.every((line) => numbered.test(line))) {
          return <ol key={index}>{lines.map((line, i) => <li key={i}>{inline(line.replace(numbered, ""))}</li>)}</ol>;
        }
        return <p key={index}>{lines.map((line, i) => <Fragment key={i}>{i > 0 && <br />}{inline(line)}</Fragment>)}</p>;
      })}
    </div>
  );
}
