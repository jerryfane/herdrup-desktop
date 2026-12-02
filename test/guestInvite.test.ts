import { expect, test } from "bun:test";
import { GUEST_ACCESS, GUEST_NAME_RULE, guestAccessSummary, guestName, guestOwnerName, guestShareFormState, inviteGramState, inviteMachineLabel, shareableInviteURL } from "../src/guestInviteModel";

test("invitation names preserve ASCII guest limits and Unicode owner graphemes", () => {
  expect(guestName(" alex.smith-2_ ")).toBe("alex.smith-2_");
  expect(guestName("a".repeat(32))).toBe("a".repeat(32));
  expect(guestName("a".repeat(33))).toBeNull();
  expect(guestName("_alex")).toBeNull();
  expect(guestName("al éx")).toBeNull();
  const accented = "e\u0301".repeat(64);
  expect(guestOwnerName(` ${accented} `)).toBe(accented);
  expect(guestOwnerName(accented + "x")).toBeNull();
  expect(guestOwnerName(" \n ")).toBeNull();
});

test("legacy invitation links move only eligible fragments into the relay path", () => {
  expect(shareableInviteURL("https://relay.example/team/i#Abc_12-xy")).toBe("https://relay.example/team/i/Abc_12-xy");
  expect(shareableInviteURL("https://relay.example/i/Abc_12-xy")).toBe("https://relay.example/i/Abc_12-xy");
  expect(shareableInviteURL("https://user@relay.example/i#payload")).toBe("https://user@relay.example/i#payload");
  expect(shareableInviteURL("https://relay.example/i?#payload")).toBe("https://relay.example/i?#payload");
  expect(shareableInviteURL("https://relay.example/elsewhere#payload")).toBe("https://relay.example/elsewhere#payload");
  expect(shareableInviteURL("herdrup://guest-invite#payload")).toBe("herdrup://guest-invite#payload");
});

test("the invite receipt names the machine as herdr created the invite", () => {
  expect(inviteMachineLabel({ invite_id: "i1", name: "alex", machine_label: "New" }, "Old")).toBe("New");
  expect(inviteMachineLabel({ invite_id: "i1", name: "alex" }, "Old")).toBe("Old");
  expect(inviteMachineLabel({ invite_id: "i1", name: "alex", machine_label: " " }, "Old")).toBe("Old");
});

test("the share form submits only once details load, both names are valid and nothing is in flight", () => {
  const base = { owner: "Jerry", name: "alex", savedOwner: "", loaded: true, creating: false };
  expect(guestShareFormState(base)).toEqual({ nameError: null, hint: { owner: "Jerry", shownAs: "alex (via HerdrUp)" }, submission: { guest: "alex", ownerName: "Jerry" } });
  expect(guestShareFormState({ ...base, loaded: false }).submission).toBeNull();
  expect(guestShareFormState({ ...base, creating: true }).submission).toBeNull();
  expect(guestShareFormState({ ...base, owner: " " }).submission).toBeNull();
  expect(guestShareFormState({ ...base, owner: "", savedOwner: "Sam" })).toMatchObject({ submission: { guest: "alex", ownerName: "Sam" }, hint: { owner: "Sam" } });
});

test("the share hint previews the shown name until the name breaks its rule", () => {
  const base = { owner: "", name: "", savedOwner: "", loaded: true, creating: false };
  expect(guestShareFormState(base)).toMatchObject({ nameError: null, hint: { owner: "you", shownAs: "their-name (via HerdrUp)" }, submission: null });
  expect(guestShareFormState({ ...base, name: "-bad" })).toMatchObject({ nameError: GUEST_NAME_RULE, hint: null, submission: null });
});

test("the access summary comes from the one capability list", () => {
  expect(guestAccessSummary()).toEqual({ name: "Watch and send messages", detail: "Can't type into the terminal" });
  const typing = GUEST_ACCESS.map(a => ({ ...a, on: true }));
  expect(guestAccessSummary(typing)).toEqual({ name: "Watch, send messages and type into the terminal", detail: "" });
});

test("the receipt says when requested Gram sharing needs a newer herdr", () => {
  expect(inviteGramState({ invite_id: "i", name: "a", share_gram: true }, true)).toBe("Shared");
  expect(inviteGramState({ invite_id: "i", name: "a", share_gram: false }, true)).toBe("Not shared · update Herdr to share Gram");
  expect(inviteGramState({ invite_id: "i", name: "a" }, false)).toBe("Not shared");
});
