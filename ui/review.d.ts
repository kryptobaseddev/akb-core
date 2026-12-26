/** The review screen as a custom element. Importing this file defines `<akb-review src="/knowledge">`. */
export declare class AkbReviewElement extends HTMLElement {
  /** Replace it to send your own headers. */
  request: (url: string, init?: RequestInit) => Promise<Response>;
  show(view: "pending" | "published" | "attention" | "entry", key?: string): Promise<void>;
}
/** `whole` marks a stretch too different to compare: all of it as it was, then as it is. */
export declare function words(before: string, after: string): { how: "same" | "cut" | "add"; text: string; whole?: true }[];
