"use client";
import { createElement, useSyncExternalStore } from "react";
import "./review.js";
const plain = (url, init) => fetch(url, init), never = () => () => {};
/** The review screen in a React app. `src` is where `akbReview` is mounted. */
export function AkbReview({ src, request, ...rest }) {
  // The element loads as soon as it is in the page, so it must be made here, with `request` already on it. Made by the server, it would ask without your headers first.
  const here = useSyncExternalStore(never, () => true, () => false);
  // `request` stands before `src`: React sets them in this order, and a new `src` loads at once.
  return here ? createElement("akb-review", { ...rest, request: request ?? plain, src }) : null;
}
