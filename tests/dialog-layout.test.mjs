import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const styles = await readFile(new URL("../styles.css", import.meta.url), "utf8");

function declarationsFor(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = styles.match(new RegExp(`^\\s*${escaped}\\s*\\{([^}]*)\\}`, "m"));
  assert.ok(match, `Expected CSS rule for ${selector}`);
  return match[1];
}

test("constrains the holding dialog to a scrollable viewport body", () => {
  const dialog = declarationsFor(".detail-modal[open]");
  assert.match(dialog, /display:\s*flex/);
  assert.match(dialog, /flex-direction:\s*column/);

  const header = declarationsFor(".detail-modal > .modal-header");
  assert.match(header, /flex:\s*0 0 auto/);

  const body = declarationsFor(".detail-modal > .detail-body");
  assert.match(body, /flex:\s*1 1 auto/);
  assert.match(body, /min-height:\s*0/);
  assert.match(body, /max-height:\s*none/);
  assert.match(body, /overflow-y:\s*auto/);
  assert.match(body, /overscroll-behavior:\s*contain/);
  assert.match(styles, /body:has\(dialog\[open\]\)[\s\S]*?overflow:\s*hidden/);
});

test("keeps the holding dialog responsive and clear of mobile safe areas", () => {
  const baseModal = declarationsFor(".modal");
  assert.match(baseModal, /max-height:\s*min\(calc\(100dvh - 32px\), 920px\)/);

  assert.match(
    styles,
    /@media \(max-width: 560px\)[\s\S]*?\.modal\s*\{[^}]*max-height:\s*calc\(100dvh - 12px\)/,
  );

  const detailBody = declarationsFor(".detail-body");
  assert.match(
    detailBody,
    /padding-bottom:\s*calc\(28px \+ env\(safe-area-inset-bottom, 0px\)\)/,
  );

  const quoteAction = declarationsFor(".inline-quote-action");
  assert.match(quoteAction, /display:\s*block/);
  assert.match(quoteAction, /max-width:\s*100%/);
});
