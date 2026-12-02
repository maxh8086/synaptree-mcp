// Minimal fake DOM for running the viewer under vm. Records created elements, keeps an id registry,
// bubbles dispatched events to ancestors, and throws on HTML sinks (innerHTML, outerHTML, document.write).
export function createFakeDocument() {
  const registry = new Map();
  const created = [];
  const refuse = (what) => { throw new Error(`fake DOM: ${what} is not allowed`); };

  class FakeElement {
    constructor(tagName, namespaceURI = null) {
      this.tagName = tagName;
      this.namespaceURI = namespaceURI;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.value = '';
      this.text = '';
      created.push(this);
    }
    get textContent() { return this.text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this.text = String(v);
    }
    get innerHTML() { return ''; }
    set innerHTML(_) { refuse('innerHTML'); }
    get outerHTML() { return ''; }
    set outerHTML(_) { refuse('outerHTML'); }
    insertAdjacentHTML() { refuse('insertAdjacentHTML'); }
    setAttribute(name, value) {
      const v = String(value);
      this.attributes.set(name, v);
      if (name === 'id') registry.set(v, this);
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
  }

  const document = {
    createElement: (tag) => new FakeElement(String(tag).toLowerCase()),
    createElementNS: (ns, tag) => new FakeElement(String(tag), String(ns)),
    getElementById: (id) => registry.get(String(id)) ?? null,
    write: () => refuse('document.write'),
  };

  return {
    document,
    created,
    dispatch(target, type) {
      const event = { type, target, preventDefault() {} };
      for (let node = target; node; node = node.parentNode) {
        for (const fn of node.listeners.get(type) ?? []) fn(event);
      }
      return event;
    },
  };
}
