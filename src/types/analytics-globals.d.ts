// Third-party tracking globals injected by the GTM / gtag / Meta Pixel snippets in __root.tsx.
export {};

declare global {
  interface Window {
    dataLayer?: Array<Record<string, unknown>>;
    gtag?: (...args: unknown[]) => void;
    fbq?: (...args: unknown[]) => void;
  }
}
