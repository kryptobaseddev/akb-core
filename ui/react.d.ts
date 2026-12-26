import type { ReactElement } from "react";
export declare function AkbReview(props: { /** Where `akbReview` is mounted, such as "/knowledge". */ src: string; /** Set this to send your own headers. */ request?: (url: string, init?: RequestInit) => Promise<Response>; className?: string; id?: string }): ReactElement | null;
