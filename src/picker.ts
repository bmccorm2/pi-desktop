// Filterable list in a modal: type to filter, Up/Down to move, Enter or click to pick, Esc to cancel.
import { el, plain } from "./dom";

interface Opts<T> { title: string; current?: T; query?: string; hint?: (t: T) => string }

export function pick<T>(items: T[], text: (t: T) => string, o: Opts<T>): Promise<T | undefined> {
  const dlg = el("dialog", "picker");
  const input = plain(el("input", "picker-filter"));
  input.placeholder = `${o.title}…`;
  input.value = o.query ?? "";
  const list = el("div", "picker-list");
  dlg.append(input, list);
  document.body.append(dlg);

  let shown: T[] = [];
  let sel = 0;
  let chosen: T | undefined;
  const finish = (t?: T) => {
    chosen = t;
    dlg.close();
  };
  // Moves the highlight without rebuilding the list.
  const select = (i: number) => {
    list.children[sel]?.classList.remove("sel");
    sel = i;
    list.children[sel]?.classList.add("sel");
  };
  const render = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = items.filter((t) => words.every((w) => `${text(t)} ${o.hint?.(t) ?? ""}`.toLowerCase().includes(w)));
    sel = Math.min(Math.max(sel, 0), Math.max(shown.length - 1, 0));
    list.replaceChildren(
      ...shown.map((t, i) => {
        const row = el("div", `picker-row${t === o.current ? " on" : ""}${i === sel ? " sel" : ""}`);
        row.append(el("span", "", text(t)));
        if (o.hint) row.append(el("span", "picker-hint", o.hint(t)));
        row.onclick = () => finish(t);
        row.onmousemove = () => sel !== i && select(i);
        return row;
      }),
    );
    if (!shown.length) list.append(el("div", "picker-row empty-row", "No matches"));
    list.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
  };

  input.oninput = () => {
    sel = 0;
    render();
  };
  input.onkeydown = (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      sel += ev.key === "ArrowDown" ? 1 : -1;
      render();
    } else if (ev.key === "Enter" && !ev.isComposing) {
      ev.preventDefault();
      if (shown[sel] !== undefined) finish(shown[sel]);
    }
  };
  dlg.onclick = (ev) => {
    if (ev.target === dlg) dlg.close(); // backdrop
  };

  const cur = o.current === undefined ? -1 : items.indexOf(o.current);
  if (cur >= 0 && !o.query) sel = cur;
  render();
  dlg.showModal();
  input.focus();
  return new Promise((resolve) => {
    dlg.onclose = () => {
      dlg.remove();
      resolve(chosen);
    };
  });
}
