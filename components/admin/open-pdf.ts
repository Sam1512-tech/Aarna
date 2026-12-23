/**
 * Asks the server for a PDF and shows it in a new tab.
 *
 * The tab is opened first, in the click itself, and filled once the PDF is
 * ready. Safari (and every browser on iPhone) silently refuses a tab opened
 * later than that, so the button looked as if it did nothing. If the tab is
 * refused anyway, the PDF is downloaded instead.
 *
 * Call it directly from the click handler, before awaiting anything. Throws an
 * Error whose message can be shown to the admin.
 */
export async function openPdf(
  url: string,
  body: unknown,
  { fileName, failed }: { fileName: string; failed: string },
): Promise<void> {
  const tab = window.open("", "_blank");
  if (tab) tab.document.title = "Preparing…";

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (!res?.ok) {
      const reply = await res?.json().catch(() => null);
      throw new Error(reply?.error ?? failed);
    }

    const pdf = URL.createObjectURL(await res.blob());
    // Long enough to read, print or save it; then the memory is given back.
    window.setTimeout(() => URL.revokeObjectURL(pdf), 10 * 60 * 1000);

    if (tab && !tab.closed) {
      tab.location.href = pdf;
    } else {
      const link = document.createElement("a");
      link.href = pdf;
      link.download = fileName;
      link.click();
    }
  } catch (err) {
    tab?.close();
    throw err;
  }
}
