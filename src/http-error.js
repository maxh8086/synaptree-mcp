// Leaf module: the HTTP-style error shared by refresh.js, tools.js and the export modules. No imports.
export class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
