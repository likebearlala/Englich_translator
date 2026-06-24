document.getElementById("openPdfTranslator").addEventListener("click", () => {
  chrome.tabs.create({
    url: chrome.runtime.getURL("pdf.html")
  });
});
