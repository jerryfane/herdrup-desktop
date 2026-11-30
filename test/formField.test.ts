import { afterEach, beforeEach, expect, test } from "bun:test";
import { formField } from "../src/formField";
import { FakeDocument, FakeElement } from "./fakeDom";

const globals = globalThis as { document: Document };
let previousDocument: Document;

beforeEach(() => {
  previousDocument = globals.document;
  globals.document = new FakeDocument() as unknown as Document;
});
afterEach(() => { globals.document = previousDocument; });

test("formField owns additional description IDs and creates an error only when invalid", () => {
  const input = document.createElement("input");
  input.id = "rename";
  const preview = document.createElement("p");
  preview.textContent = "Will be saved as planner";
  const field = formField("Name", input, "Lowercase letters", [preview]);
  const children = (field.root as unknown as FakeElement).children;

  expect(children).toContain(preview);
  expect(input.getAttribute("aria-describedby")).toBe("rename-hint rename-description-1");
  expect(children.some(node => node.className === "form-field-error")).toBe(false);

  field.invalid("Choose another name");
  expect(children.at(-1)?.textContent).toBe("Choose another name");
  expect(input.getAttribute("aria-describedby")).toBe("rename-hint rename-description-1 rename-error");
  expect(input.getAttribute("aria-invalid")).toBe("true");

  field.invalid(null);
  expect(input.getAttribute("aria-describedby")).toBe("rename-hint rename-description-1");
  expect(input.getAttribute("aria-invalid")).toBeNull();
  expect(children.at(-1)?.hidden).toBe(true);
});
