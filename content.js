(function () {
  const TRANSLATION_CLASS = "immersive-translate-text";
  const WIDGET_CLASS = "immersive-translate-widget";
  const MEETING_OVERLAY_CLASS = "immersive-meeting-translation";
  const TRANSLATED_ATTR = "data-immersive-translate-source";
  const TARGET_LANG = "zh-TW";
  const MAX_BATCH_SIZE = 18;
  const MIN_TEXT_LENGTH = 18;
  const MAX_TEXT_LENGTH = 3200;

  const translatedCache = new Map();
  let enabled = false;
  let translating = false;
  let dragState = null;
  let meetingObserver = null;
  let meetingLastSource = "";
  let meetingTranslateTimer = null;
  let meetingOverlay = null;

  const widget = createWidget();
  document.documentElement.appendChild(widget);
  restoreWidgetPosition();

  widget.addEventListener("pointerdown", onPointerDown);
  widget.addEventListener("click", onWidgetClick);

  function createWidget() {
    const button = document.createElement("button");
    button.className = WIDGET_CLASS;
    button.type = "button";
    button.textContent = "譯";
    button.title = "拖曳移動，點擊顯示或隱藏中文翻譯";
    button.setAttribute("aria-label", "切換中文翻譯");
    button.dataset.active = "false";
    button.dataset.loading = "false";
    return button;
  }

  function onPointerDown(event) {
    if (event.button !== 0) return;

    const rect = widget.getBoundingClientRect();
    dragState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false
    };

    widget.setPointerCapture(event.pointerId);
    widget.addEventListener("pointermove", onPointerMove);
    widget.addEventListener("pointerup", onPointerUp, { once: true });
    widget.addEventListener("pointercancel", onPointerUp, { once: true });
  }

  function onPointerMove(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;

    const deltaX = Math.abs(event.clientX - dragState.startX);
    const deltaY = Math.abs(event.clientY - dragState.startY);
    if (deltaX + deltaY > 4) dragState.moved = true;

    const nextLeft = clamp(event.clientX - dragState.offsetX, 8, window.innerWidth - widget.offsetWidth - 8);
    const nextTop = clamp(event.clientY - dragState.offsetY, 8, window.innerHeight - widget.offsetHeight - 8);

    widget.style.left = `${nextLeft}px`;
    widget.style.top = `${nextTop}px`;
    widget.style.right = "auto";
    widget.style.bottom = "auto";
  }

  function onPointerUp(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;

    widget.releasePointerCapture(event.pointerId);
    widget.removeEventListener("pointermove", onPointerMove);

    const rect = widget.getBoundingClientRect();
    chrome.storage.local.set({
      immersiveTranslateWidgetPosition: {
        left: rect.left,
        top: rect.top
      }
    });

    setTimeout(() => {
      dragState = null;
    }, 0);
  }

  async function onWidgetClick(event) {
    if (dragState?.moved) {
      event.preventDefault();
      return;
    }

    enabled = !enabled;
    widget.dataset.active = String(enabled);

    if (!enabled) {
      hideTranslations();
      stopMeetingTranslation();
      return;
    }

    if (isMeetingSite()) {
      startMeetingTranslation();
      return;
    }

    await showTranslations();
  }

  async function showTranslations() {
    if (translating) return;

    translating = true;
    widget.dataset.loading = "true";

    try {
      const candidates = collectCandidates();

      for (let index = 0; index < candidates.length && enabled; index += MAX_BATCH_SIZE) {
        const batch = candidates.slice(index, index + MAX_BATCH_SIZE);
        await Promise.all(batch.map(translateElement));
      }
    } finally {
      translating = false;
      widget.dataset.loading = "false";
    }
  }

  function hideTranslations() {
    document.querySelectorAll(`.${TRANSLATION_CLASS}`).forEach((node) => {
      node.hidden = true;
    });
  }

  function startMeetingTranslation() {
    ensureMeetingOverlay();
    updateMeetingOverlay("請先開啟會議平台內建字幕。偵測到英文字幕後會自動顯示中文翻譯。", "");

    if (meetingObserver) return;

    meetingObserver = new MutationObserver(scheduleMeetingCaptionTranslation);
    meetingObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
    scheduleMeetingCaptionTranslation();
  }

  function stopMeetingTranslation() {
    if (meetingObserver) {
      meetingObserver.disconnect();
      meetingObserver = null;
    }

    if (meetingTranslateTimer) {
      clearTimeout(meetingTranslateTimer);
      meetingTranslateTimer = null;
    }

    if (meetingOverlay) {
      meetingOverlay.hidden = true;
    }

    meetingLastSource = "";
  }

  function scheduleMeetingCaptionTranslation() {
    if (!enabled || !isMeetingSite()) return;

    if (meetingTranslateTimer) clearTimeout(meetingTranslateTimer);
    meetingTranslateTimer = setTimeout(translateMeetingCaption, 650);
  }

  async function translateMeetingCaption() {
    meetingTranslateTimer = null;
    const source = findMeetingCaptionText();

    if (!source) {
      updateMeetingOverlay("尚未偵測到字幕。請在會議中開啟即時字幕。", "");
      return;
    }

    if (source === meetingLastSource) return;
    meetingLastSource = source;
    updateMeetingOverlay("翻譯中...", source);

    try {
      const translated = await translateText(source);
      updateMeetingOverlay(translated || "沒有可顯示的翻譯。", source);
    } catch (error) {
      updateMeetingOverlay("字幕翻譯失敗，請稍後再試。", source, true);
    }
  }

  function ensureMeetingOverlay() {
    if (meetingOverlay) {
      meetingOverlay.hidden = false;
      return meetingOverlay;
    }

    meetingOverlay = document.createElement("section");
    meetingOverlay.className = MEETING_OVERLAY_CLASS;
    meetingOverlay.innerHTML = `
      <div class="immersive-meeting-source"></div>
      <div class="immersive-meeting-target"></div>
    `;
    document.documentElement.appendChild(meetingOverlay);
    return meetingOverlay;
  }

  function updateMeetingOverlay(targetText, sourceText, isError = false) {
    ensureMeetingOverlay();
    meetingOverlay.hidden = false;
    meetingOverlay.dataset.error = String(isError);
    meetingOverlay.querySelector(".immersive-meeting-source").textContent = sourceText || "";
    meetingOverlay.querySelector(".immersive-meeting-target").textContent = targetText || "";
  }

  function findMeetingCaptionText() {
    const platformSelectors = getMeetingCaptionSelectors();
    const selectorText = platformSelectors
      .flatMap((selector) => Array.from(document.querySelectorAll(selector)))
      .map((element) => normalizeText(element.innerText || element.textContent || ""))
      .filter(isLikelyCaptionText);

    if (selectorText.length > 0) return selectorText.slice(-3).join(" ");

    const fallbackText = Array.from(document.querySelectorAll("div, span"))
      .filter((element) => {
        if (element.closest(`.${WIDGET_CLASS}, .${MEETING_OVERLAY_CLASS}`)) return false;
        const rect = element.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 12) return false;
        if (rect.top < window.innerHeight * 0.45) return false;
        return true;
      })
      .map((element) => normalizeText(element.innerText || element.textContent || ""))
      .filter(isLikelyCaptionText);

    return fallbackText.slice(-2).join(" ");
  }

  function getMeetingCaptionSelectors() {
    const host = window.location.hostname;

    if (host.includes("meet.google.com")) {
      return [
        "[jsname='tgaKEf']",
        "[data-message-text]",
        "[aria-live='polite']",
        "[aria-live='assertive']"
      ];
    }

    if (host.includes("zoom.us")) {
      return [
        ".live-transcription-subtitle__item",
        ".closed-caption-content",
        ".caption-window",
        "[aria-live='polite']",
        "[aria-live='assertive']"
      ];
    }

    if (host.includes("teams.microsoft.com")) {
      return [
        "[data-tid*='caption']",
        "[class*='caption']",
        "[aria-live='polite']",
        "[aria-live='assertive']"
      ];
    }

    return [];
  }

  function isLikelyCaptionText(text) {
    if (text.length < 8 || text.length > 420) return false;
    if (!/[A-Za-z]{3,}/.test(text)) return false;
    if (/^(mute|camera|share|leave|chat|people|record|settings)$/i.test(text)) return false;

    const latinChars = (text.match(/[A-Za-z]/g) || []).length;
    const cjkChars = (text.match(/[\u3400-\u9FFF]/g) || []).length;
    return latinChars > cjkChars * 2;
  }

  function isMeetingSite() {
    const host = window.location.hostname;
    return host.includes("meet.google.com")
      || host.includes("zoom.us")
      || host.includes("teams.microsoft.com");
  }

  function collectCandidates() {
    const selectors = [
      "article p",
      "article li",
      "article blockquote",
      "article div",
      "main p",
      "main li",
      "main blockquote",
      "main div",
      "section p",
      "section li",
      "section div",
      "[role='main'] p",
      "[role='main'] li",
      "[role='main'] div",
      "[class*='abstract']",
      "[class*='summary']",
      "[class*='tldr']",
      "h1",
      "h2",
      "h3",
      "h4",
      "p",
      "li",
      "blockquote"
    ].join(",");

    const seen = new Set();
    return Array.from(document.querySelectorAll(selectors))
      .filter((element) => {
        if (seen.has(element)) return false;
        seen.add(element);
        return isTranslatableElement(element);
      })
      .slice(0, 220);
  }

  function isTranslatableElement(element) {
    if (element.closest(`.${WIDGET_CLASS}, .${TRANSLATION_CLASS}, nav, header, footer, aside, script, style, code, pre, textarea, input, select, button`)) {
      return false;
    }

    if (element.hasAttribute(TRANSLATED_ATTR)) return true;
    if (containsNestedTextBlock(element)) return false;

    const text = normalizeText(element.innerText || element.textContent || "");
    if (text.length < MIN_TEXT_LENGTH) return false;
    if (text.length > MAX_TEXT_LENGTH) return false;
    if (!/[A-Za-z]{3,}/.test(text)) return false;

    const latinChars = (text.match(/[A-Za-z]/g) || []).length;
    const cjkChars = (text.match(/[\u3400-\u9FFF]/g) || []).length;
    return latinChars > cjkChars * 2;
  }

  function containsNestedTextBlock(element) {
    const textBlockTags = new Set([
      "P",
      "LI",
      "BLOCKQUOTE",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6"
    ]);

    return Array.from(element.children).some((child) => {
      if (child.classList.contains(TRANSLATION_CLASS)) return false;

      const childText = normalizeText(child.innerText || child.textContent || "");
      if (childText.length < MIN_TEXT_LENGTH) return false;
      if (textBlockTags.has(child.tagName)) return true;

      const display = window.getComputedStyle(child).display;
      return /^(block|flex|grid|list-item|table|flow-root)/.test(display);
    });
  }

  async function translateElement(element) {
    const existingTranslation = findExistingTranslation(element);
    if (existingTranslation) {
      existingTranslation.hidden = false;
      return;
    }

    const sourceText = normalizeText(element.innerText || element.textContent || "");
    element.setAttribute(TRANSLATED_ATTR, "true");

    const translationNode = document.createElement("div");
    translationNode.className = TRANSLATION_CLASS;
    translationNode.textContent = "翻譯中...";
    element.insertAdjacentElement("afterend", translationNode);

    try {
      const translatedText = await translateText(sourceText);
      translationNode.textContent = translatedText || "沒有可顯示的翻譯。";
    } catch (error) {
      translationNode.dataset.error = "true";
      translationNode.textContent = "翻譯失敗，請稍後再試。";
      console.warn("[Immersive Translate Helper] Translation failed:", error);
    }
  }

  function findExistingTranslation(element) {
    const next = element.nextElementSibling;
    return next?.classList.contains(TRANSLATION_CLASS) ? next : null;
  }

  async function translateText(text) {
    if (translatedCache.has(text)) return translatedCache.get(text);

    const endpoint = new URL("https://translate.googleapis.com/translate_a/single");
    endpoint.searchParams.set("client", "gtx");
    endpoint.searchParams.set("sl", "en");
    endpoint.searchParams.set("tl", TARGET_LANG);
    endpoint.searchParams.set("dt", "t");
    endpoint.searchParams.set("q", text);

    const response = await fetch(endpoint.toString());
    if (!response.ok) {
      throw new Error(`Translate request failed with ${response.status}`);
    }

    const payload = await response.json();
    const translated = Array.isArray(payload?.[0])
      ? payload[0].map((part) => part?.[0] || "").join("")
      : "";

    translatedCache.set(text, translated);
    return translated;
  }

  function normalizeText(text) {
    return text.replace(/\s+/g, " ").trim();
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function restoreWidgetPosition() {
    chrome.storage.local.get("immersiveTranslateWidgetPosition", (result) => {
      const position = result.immersiveTranslateWidgetPosition;
      if (!position) return;

      const left = clamp(Number(position.left) || 22, 8, window.innerWidth - widget.offsetWidth - 8);
      const top = clamp(Number(position.top) || 24, 8, window.innerHeight - widget.offsetHeight - 8);

      widget.style.left = `${left}px`;
      widget.style.top = `${top}px`;
      widget.style.right = "auto";
      widget.style.bottom = "auto";
    });
  }
})();
