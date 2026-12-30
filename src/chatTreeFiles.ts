/** Where the files a `:::tree` block names lie: a row gives only a name, its folder is the rows above. */

/** The folder of a tree row, "" for the project folder. When a tree has one top folder, that folder is
 *  either the project itself or a folder in it: `dir` is the likelier reading, `other` the second. */
export interface TreeFolder {
 readonly dir: string;
 readonly other?: string;
}

const PROJECT: TreeFolder = { dir: "" };

/** Any path that starts at a root, not at the folder it is written in. */
const ABSOLUTE = /^(?:\/|~\/|[A-Za-z]:)/;

/** `path` as written on a row in `folder` (ending in "/"). A path that already names the folder, or
 *  starts at a root, is whole. */
export function joinTreePath(folder: string, path: string): string {
 return ABSOLUTE.test(path) || (path !== folder && path.startsWith(folder)) ? path : folder + path;
}

const childrenOf = (el: Element, className: string): HTMLElement[] =>
 Array.from(el.childNodes).filter((n): n is HTMLElement => n.nodeType === 1 && ` ${(n as HTMLElement).className} `.includes(` ${className} `));

/** The path a folder row names ("src/ (new)" → "src/", "./" → ""), null where it names none. */
function folderName(label: string): string | null {
 const text = label.trim();
 const name = /^(\S+\/)(?:\s|$)/.exec(text)?.[1] ?? (/^\S+$/.test(text) ? `${text}/` : null);
 if (!name || name.includes("\\") || /(?:^|\/)\.\.\//.test(name)) return null;
 return name.replace(/^(?:\.\/)+/, "");
}

/** What a top row makes of its folder. `cwd` is the agent's folder, "" when unknown. */
function topFolder(name: string, only: boolean, cwd: string): TreeFolder | null {
 // The app opens no "~/" path: it stands only for the project folder, where that is what it names.
 if (name.startsWith("~/")) return name.length > 2 && `${cwd}/`.endsWith(name.slice(1)) ? PROJECT : null;
 if (!only || !name || ABSOLUTE.test(name)) return { dir: name };
 return cwd && `${cwd}/`.endsWith(`/${name}`) ? { dir: "", other: name } : { dir: name, other: "" };
}

function folderIn(folder: TreeFolder | null, name: string): TreeFolder | null {
 if (name.startsWith("~/")) return null;
 if (ABSOLUTE.test(name)) return { dir: name };
 if (!folder) return null;
 const dir = joinTreePath(folder.dir, name);
 return folder.other === undefined ? { dir } : { dir, other: joinTreePath(folder.other, name) };
}

/** The folder of every file row in a drawn `.chat-tree`, by its label. A row whose folder is unclear is
 *  left out: its names stay as the reply wrote them. */
export function treeFolders(tree: HTMLElement, cwd = ""): Map<Element, TreeFolder> {
 const folders = new Map<Element, TreeFolder>();
 const walk = (list: HTMLElement, folder: TreeFolder | null): void => {
  const rows = childrenOf(list, "chat-tree-item");
  for (const row of rows) {
   const label = childrenOf(row, "chat-tree-row").flatMap(r => childrenOf(r, "chat-tree-label"))[0];
   const nested = childrenOf(row, "chat-tree-branch")[0];
   if (!nested) {
    if (label && folder && folder !== PROJECT) folders.set(label, folder);
    continue;
   }
   const name = label ? folderName(label.textContent ?? "") : null;
   const inside = name === null ? null
    : list === tree ? topFolder(name, rows.length === 1, cwd)
    : folderIn(folder, name);
   walk(nested, inside);
  }
 };
 walk(tree, PROJECT);
 return folders;
}
