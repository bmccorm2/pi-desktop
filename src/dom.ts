export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

// Turns off autocorrect, auto-capitalization, spellcheck, and autocomplete on a text field.
export function plain<T extends HTMLInputElement | HTMLTextAreaElement>(e: T): T {
  e.spellcheck = false;
  e.autocomplete = "off";
  e.setAttribute("autocorrect", "off");
  e.setAttribute("autocapitalize", "off");
  return e;
}
