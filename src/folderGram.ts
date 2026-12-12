// A folder share's Gram recipient (`herdr#870`): its guest writes to one agent
// in the shared folder, chosen by terminal ID, herdr refusing any other. No
// member is ever picked for the guest and none is found by name: a rename
// keeps the destination, and an agent that takes the chosen one's name never
// receives the post (desk_gram_compose.go folderGramRecipient).

/** One agent a folder share's guest can write to: terminal, its terminal ID, is who it is; name only labels it. */
export interface FolderGramMember { terminal: string; name: string }

/** The agents a folder share's guest can write to, from one agent.list reply: its named agents with a terminal,
 *  none when the reply is not the shared folder's or the folder is deleted (folderGramMembers). */
export function folderGramMembers(folderID: string, reply: unknown): FolderGramMember[] {
 const obj = typeof reply === "object" && reply !== null ? reply as Record<string, unknown> : null;
 const folder = obj && typeof obj.folder === "object" && obj.folder !== null ? obj.folder as Record<string, unknown> : null;
 if (!folder || folder.id !== folderID || folder.deleted === true || !Array.isArray(obj?.agents)) return [];
 const members: FolderGramMember[] = [];
 for (const a of obj.agents as unknown[]) {
  const row = typeof a === "object" && a !== null ? a as Record<string, unknown> : {};
  if (typeof row.terminal_id === "string" && row.terminal_id !== "" && typeof row.name === "string" && row.name.trim() !== "") members.push({ terminal: row.terminal_id, name: row.name });
 }
 return members;
}

/** Whether two member lists hold the same terminals, in any order and whatever their names: a folder Gram's
 *  authorization (sameFolderScope). */
export function sameFolderScope(a: readonly FolderGramMember[], b: readonly FolderGramMember[]): boolean {
 const as = new Set(a.map((m) => m.terminal)), bs = new Set(b.map((m) => m.terminal));
 return as.size === bs.size && [...bs].every((t) => as.has(t));
}

/** The member a folder share's guest writes to: the one whose terminal ID it chose, while that terminal is among
 *  members. None chosen, or a terminal no longer in the folder, throws. */
export function folderGramRecipient(folder: string, terminal: string, members: readonly FolderGramMember[]): FolderGramMember {
 if (terminal === "") throw new Error(`Choose the agent in ${folder} the message goes to.`);
 const member = members.find((m) => m.terminal === terminal);
 if (!member) throw new Error(`The agent you chose is no longer in ${folder}. Choose who the message goes to.`);
 return member;
}
