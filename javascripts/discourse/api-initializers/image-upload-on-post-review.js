import { apiInitializer } from "discourse/lib/api";
import { ajax } from "discourse/lib/ajax";
import { popupAjaxError } from "discourse/lib/ajax-error";
import {
  authorizedExtensions,
  authorizesAllExtensions,
  validateUploadedFile,
} from "discourse/lib/uploads";
import { i18n } from "discourse-i18n";
import { settings, themePrefix } from "virtual:theme";

/*
 * Image upload on post review — Discourse 2026.11.0
 *
 * Adds an "upload image" button to the DEditor used by the review queue
 * (components/reviewable-field-editor.gjs, field "payload.raw").
 *
 * Security model
 * --------------
 * The real security boundary is the server: POST /uploads.json requires login,
 * a CSRF token (added by `ajax`), is rate limited (max_uploads_per_minute),
 * checks authorized_extensions / trust level, sniffs the real file type and
 * sanitizes SVG. This component grants no new permission: it only offers a UI
 * that calls the same endpoint the composer uses.
 *
 * On top of that, the client is defensive (fail closed):
 *  - button only for staff (optionally category moderators);
 *  - button rendered only in the review route and never in the composer;
 *  - at click time the editor must really be inside a reviewable edit form;
 *  - strict image allowlist (SVG opt-in), intersected with site settings;
 *  - one upload at a time per editor;
 *  - the server response is validated and the markdown is built from scratch
 *    (no untrusted string reaches the editor without sanitization);
 *  - the text is inserted at the cursor position *at the end* of the upload,
 *    never on a stale selection, and only if the editor still exists.
 */

const BUTTON_ID = "image-upload-on-post-review";
const REVIEW_ROUTES = new Set(["review.index", "review.show"]);
const REVIEW_EDITOR_SELECTOR = ".review-item .editable-fields .editable-field";

// Strict allowlist. "ico" (core considers it an image) is intentionally excluded.
const BASE_IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "heic",
  "heif",
  "jxl",
];

// upload://<base62 sha1>[.<ext>]
const SHORT_URL_REGEX = /^upload:\/\/([A-Za-z0-9]{1,64})(?:\.([A-Za-z0-9]{1,10}))?$/;
const MAX_DIMENSION = 100000;
const MAX_ALT_LENGTH = 120;

// Editors with an upload in progress (WeakSet: no leaks if the editor is destroyed).
const busyEditors = new WeakSet();

function t(key, opts) {
  return i18n(themePrefix(`review_upload.${key}`), opts);
}

function allowedExtensions(currentUser, siteSettings) {
  const own = settings.allow_svg
    ? [...BASE_IMAGE_EXTENSIONS, "svg"]
    : BASE_IMAGE_EXTENSIONS;

  const staff = !!currentUser.staff;
  if (authorizesAllExtensions(staff, siteSettings)) {
    return own;
  }

  const site = new Set(authorizedExtensions(staff, siteSettings));
  return own.filter((ext) => site.has(ext));
}

function extensionOf(name) {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(name || "");
  return match ? match[1].toLowerCase() : null;
}

function isEditorAlive(editor) {
  return (
    !!editor &&
    !editor.isDestroying &&
    !editor.isDestroyed &&
    !editor.disabled &&
    !!editor.textManipulation
  );
}

// Render-time check (no DOM: the element may not be attached yet).
function isCandidateEditor(editor, router) {
  if (!editor || editor.composerEvents || editor.extraButtons) {
    // The composer (and the translation editor) pass these args.
    return false;
  }
  return REVIEW_ROUTES.has(router.currentRouteName);
}

// Click-time check (DOM is attached): the editor must be inside a reviewable edit form.
function isInsideReviewForm(editor) {
  const element = editor?.element;
  return (
    element instanceof HTMLElement && !!element.closest(REVIEW_EDITOR_SELECTOR)
  );
}

function sanitizeAlt(filename) {
  let name = String(filename ?? "");
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    name = name.slice(0, dot);
  }

  name = name
    // control characters, line breaks, bidi overrides and zero-width characters
    .replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g, " ")
    // characters with a meaning in markdown / Discourse image syntax / HTML
    .replace(/[\[\]|()<>\\`!*_~#{}"'&=:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (name.length > MAX_ALT_LENGTH) {
    name = name.slice(0, MAX_ALT_LENGTH).trim();
  }

  return name || "image";
}

function validDimension(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_DIMENSION;
}

// Builds the markdown from scratch using only validated fields of the response.
function buildImageMarkdown(upload, allowed) {
  if (!upload || typeof upload !== "object" || Array.isArray(upload)) {
    return null;
  }

  const match = SHORT_URL_REGEX.exec(
    typeof upload.short_url === "string" ? upload.short_url : ""
  );
  if (!match) {
    return null;
  }

  // Server-side extension (from real file sniffing) must be an allowed image type.
  // FastImage reports "jpeg" while the site may only list "jpg" (or vice versa).
  const normalize = (ext) => (ext === "jpeg" ? "jpg" : ext);
  const serverExt = normalize(
    String(upload.extension ?? match[2] ?? "").toLowerCase()
  );
  if (!allowed.map(normalize).includes(serverExt)) {
    return null;
  }

  const shortUrl = `upload://${match[1]}${match[2] ? `.${match[2]}` : ""}`;
  const alt = sanitizeAlt(upload.original_filename);

  const width = upload.thumbnail_width ?? upload.width;
  const height = upload.thumbnail_height ?? upload.height;
  const size =
    validDimension(width) && validDimension(height) ? `|${width}x${height}` : "";

  return `![${alt}${size}](${shortUrl})`;
}

function insertAtCursor(editor, text) {
  const tm = editor.textManipulation;
  // Fresh selection, read *now*: the user may have kept typing during the upload.
  const sel = tm.getSelected();

  // Markdown (textarea) mode: put the image on its own line. The rich editor
  // handles block layout itself, so the text is inserted as-is there.
  if (!editor.isRichEditorEnabled) {
    const value = editor.value ?? "";
    const before = value.slice(0, sel.end);
    const after = value.slice(sel.end);
    if (before.length > 0 && !before.endsWith("\n")) {
      text = `\n${text}`;
    }
    if (after.length > 0 && !after.startsWith("\n")) {
      text = `${text}\n`;
    }
  }

  // Collapse to the end of the selection: never overwrite text the user selected.
  tm.addText({ ...sel, start: sel.end, value: "" }, text);
}

function pickFile(accept) {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = false;
    input.addEventListener(
      "change",
      () => resolve(input.files?.length === 1 ? input.files[0] : null),
      { once: true }
    );
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.click();
  });
}

async function handleClick(editor, owner) {
  const currentUser = owner.lookup("service:current-user");
  const siteSettings = owner.lookup("service:site-settings");
  const dialog = owner.lookup("service:dialog");
  const toasts = owner.lookup("service:toasts");

  if (!isEditorAlive(editor) || !isInsideReviewForm(editor)) {
    dialog.alert(t("not_review_editor"));
    return;
  }

  if (busyEditors.has(editor)) {
    dialog.alert(t("busy"));
    return;
  }

  const allowed = allowedExtensions(currentUser, siteSettings);
  if (allowed.length === 0) {
    dialog.alert(t("no_extensions"));
    return;
  }

  const file = await pickFile(allowed.map((ext) => `.${ext}`).join(","));
  if (!file) {
    return;
  }

  // Lock right after the choice, before any other await.
  if (busyEditors.has(editor)) {
    dialog.alert(t("busy"));
    return;
  }
  busyEditors.add(editor);

  try {
    const ext = extensionOf(file.name);
    const mimeOk = !file.type || /^image\//i.test(file.type);
    if (!ext || !allowed.includes(ext) || !mimeOk || !(file.size > 0)) {
      dialog.alert(t("invalid_file", { extensions: allowed.join(", ") }));
      return;
    }

    // Core checks (site authorized extensions, new-user restrictions, ...).
    // It shows its own dialog when it fails.
    if (
      !validateUploadedFile(file, {
        user: currentUser,
        siteSettings,
        imagesOnly: true,
      })
    ) {
      return;
    }

    toasts.info({ duration: "short", data: { message: t("uploading") } });

    const data = new FormData();
    data.append("upload_type", "composer");
    data.append("file", file, file.name);

    let upload;
    try {
      upload = await ajax("/uploads.json", {
        type: "POST",
        data,
        processData: false,
        contentType: false,
      });
    } catch (error) {
      popupAjaxError(error);
      return;
    }

    const markdown = buildImageMarkdown(upload, allowed);
    if (!markdown) {
      dialog.alert(t("invalid_response"));
      return;
    }

    // The editor may have been closed (cancel/save) during the upload.
    if (!isEditorAlive(editor) || !isInsideReviewForm(editor)) {
      dialog.alert(t("editor_unavailable"));
      return;
    }

    insertAtCursor(editor, markdown);
  } finally {
    busyEditors.delete(editor);
  }
}

export default apiInitializer((api) => {
  const currentUser = api.getCurrentUser();
  if (!currentUser) {
    return;
  }

  const allowed =
    currentUser.staff ||
    (settings.allow_category_moderators && currentUser.can_review === true);
  if (!allowed) {
    return;
  }

  const owner = api.container;
  const router = owner.lookup("service:router");

  api.onToolbarCreate((toolbar) => {
    // toolbar.context is the DEditor instance that is creating the toolbar.
    const editor = toolbar.context;
    if (!editor || editor.composerEvents || editor.extraButtons) {
      return;
    }

    toolbar.addButton({
      id: BUTTON_ID,
      group: "extras",
      icon: "far-image",
      title: themePrefix("review_upload.button_title"),
      className: BUTTON_ID,
      preventFocus: true,
      condition: () => isCandidateEditor(editor, router),
      action: () => {
        handleClick(editor, owner).catch((error) => {
          busyEditors.delete(editor);
          // eslint-disable-next-line no-console
          console.error("[image-upload-on-post-review]", error);
        });
      },
    });
  });
});
