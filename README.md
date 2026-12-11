# Image upload on post review

A Discourse theme component that adds an **image upload button** to the post editor of the
**review queue** (`/review`), which by default has no way to attach images.

Moderators can insert images while editing a queued post before approving it, without
copy-pasting `upload://` links by hand.

- Works with both the Markdown and the rich text editor
- Staff only by default
- Client-side defense-in-depth on top of Discourse's server-side upload checks
- English and Italian translations included

> **Compatibility:** built and verified against Discourse **2026.11.0**.

---

## Table of contents

- [How it works](#how-it-works)
- [Installation](#installation)
- [Settings](#settings)
- [Security](#security)
- [Behavior notes](#behavior-notes)
- [Testing](#testing)
- [Known limitations](#known-limitations)
- [Project structure](#project-structure)
- [License](#license)

---

## How it works

The review queue edits queued posts with the same `DEditor` component used across Discourse,
but without the composer's upload integration. This component:

1. registers a toolbar button through `api.onToolbarCreate`, only for editors that are **not**
   the composer and only on the review routes;
2. opens the browser file picker, restricted to the allowed image types;
3. uploads the file to the standard `POST /uploads.json` endpoint (`upload_type=composer`);
4. validates the server response and builds the image Markdown from scratch,
   e.g. `![photo|690x460](upload://abc123.png)`;
5. inserts it at the **current** cursor position once the upload completes (in Markdown
   mode the image is placed on its own line; in the rich text editor it becomes an image node).

When the moderator saves the edit, Discourse links the upload to the queued post, so it is
preserved through approval.

## Installation

### From the admin panel (zip)

1. Download `image-upload-on-post-review.zip` from the [releases](../../releases) page
   (or build it, see below).
2. Go to **Admin → Customize → Themes → Install → From your device** and upload the zip.
3. Add the component to your active theme(s).

### From Git

**Admin → Customize → Themes → Install → From a git repository** and paste the repository URL.

### Building the zip

The archive must contain the files at its root:

```bash
zip -r image-upload-on-post-review.zip about.json settings.yml locales javascripts
```

## Settings

| Setting | Default | Description |
|---|---|---|
| `allow_category_moderators` | `false` | Also show the button to non-staff reviewers (users with `can_review`, e.g. category group moderators). Server-side upload permissions still apply. |
| `allow_svg` | `false` | Allow SVG images. Discourse sanitizes SVG on the server, but it remains the image format with the largest attack surface, so it is opt-in. |

All user-facing strings live in `locales/*.yml` and can be overridden from
**Admin → Appearance → Site texts**.

## Security

### Threat model

The security boundary is the **server**. `POST /uploads.json`:

- requires an authenticated session and a valid CSRF token;
- is rate limited (`max_uploads_per_minute`);
- enforces `authorized_extensions` / `authorized_extensions_for_staff` and trust-level rules;
- detects the real file type (it does not trust the extension) and sanitizes SVG.

This component **grants no new permission**: it only offers a UI for an endpoint every
logged-in user can already call. Hiding the button from a user is a UX decision, not an
access control.

### Client-side hardening

On top of the server checks, the client follows a *fail-closed* approach:

| Layer | Check |
|---|---|
| User | Staff only (optionally reviewers via `allow_category_moderators`). Anonymous users never load the feature. |
| Editor creation | The button is never added to composer editors (detected via `composerEvents` / `extraButtons`). |
| Render | A `condition` renders the button only on `review.index` and `review.show`. |
| Click | The editor element must be inside `.review-item .editable-fields .editable-field`, otherwise nothing happens. |
| File | Strict allowlist (`png jpg jpeg gif webp avif heic heif jxl`, `svg` opt-in, `ico` excluded) **intersected** with the site's authorized extensions; MIME must be `image/*`; empty files are rejected; core `validateUploadedFile` checks also run. |
| Concurrency | One upload at a time per editor (tracked in a `WeakSet`, no leaks). |
| Response | `short_url` must match `^upload://[A-Za-z0-9]+(\.[A-Za-z0-9]+)?$`; the **server-detected** extension must be in the allowlist; dimensions must be bounded positive integers; no fallback to arbitrary URLs. |
| Markdown | Built from scratch. The alt text (derived from the file name) is stripped of control characters, line breaks, bidi overrides, zero-width characters and any Markdown/HTML-significant character, and truncated to 120 characters. |
| Insertion | Happens after the upload, at the cursor position read **at that moment**; the selection is collapsed so existing text is never overwritten; skipped (with a notice) if the editor was closed or disabled in the meantime. |

### Reporting a vulnerability

Please do not open a public issue for security problems. Contact the maintainer privately.

## Behavior notes

- **Edit saved, then post rejected:** the upload stays referenced by the reviewable record
  and is not removed by the orphan cleanup (this is Discourse core behavior).
- **Edit cancelled after uploading:** the upload becomes orphaned and is removed by the
  scheduled cleanup after `clean_orphan_uploads_grace_period_hours` (default 48h).
- Uploads go through the Discourse server (no direct-to-S3 upload and no client-side image
  optimization as in the composer). Very large images are downsized by the server when possible,
  or rejected with the server's error message.

## Testing

Manual checklist for a staging instance:

- [ ] `/review` → **Edit** on a queued post: the image button appears in the toolbar.
- [ ] The regular composer does **not** show the button, even when opened on `/review`.
- [ ] Uploading a PNG/JPG inserts `![name|WxH](upload://…)` at the cursor; preview renders.
- [ ] Same test with the rich text editor enabled.
- [ ] Typing during the upload: existing text is not overwritten.
- [ ] Pressing **Cancel** during the upload: a notice is shown, no console errors.
- [ ] `.svg` with `allow_svg` disabled is refused; a non-image renamed to `.png` is refused by the server.
- [ ] A non-staff user (with the setting disabled) does not see the button.
- [ ] Save the edit, approve the post: the image appears in the published post.

## Known limitations

- There is no public API to identify the review queue editor, so the component relies on a
  few internal `DEditor` properties (`textManipulation`, `composerEvents`, `extraButtons`,
  `element`). If a future Discourse release changes them, the component fails closed (the
  button disappears or shows a notice) rather than acting in the wrong place. Re-test after
  every Discourse upgrade.
- One file per upload.

## Project structure

```
.
├── LICENSE
├── about.json
├── settings.yml
├── locales/
│   ├── en.yml
│   └── it.yml
└── javascripts/
    └── discourse/
        └── api-initializers/
            └── image-upload-on-post-review.js
```

## License

[MIT](LICENSE)
