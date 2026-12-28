/** Reserve the tab in the click gesture. Keep the link usable even if the browser refuses the tab. */
export function openProviderTab(start: () => Promise<string | undefined>): {
  readonly link: Promise<string | undefined>;
  readonly cancel: () => void;
} {
  let tab = window.open("about:blank", "_blank");
  if (tab !== null) {
    tab.opener = null;
  }
  function cancel(): void {
    tab?.close();
    tab = null;
  }
  async function navigate(): Promise<string | undefined> {
    try {
      const url = await start();
      if (url !== undefined && url !== "" && tab !== null && !tab.closed) {
        tab.location.href = url;
        tab = null;
      }
      return url !== "" ? url : undefined;
    } finally {
      cancel();
    }
  }
  return { link: navigate(), cancel };
}
