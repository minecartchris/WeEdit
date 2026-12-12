import {
  ChevronRight,
  Film,
  Folder,
  FolderInput,
  FolderPlus,
  Image as ImageIcon,
  Music,
  Pencil,
  Plus,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ColumnsSlider, LibraryGrid } from "@/components/LibraryGrid";
import { ContextMenu, ContextMenuItem } from "@/components/ui/ContextMenu";
import { findTrackForMedia, makeClipFromMedia } from "@/lib/clips";
import { startDragWithSource } from "@/lib/customDrag";
import { pickMediaFiles } from "@/lib/media";
import { formatDuration, useEditor } from "@/state/editor";
import { useLibrary, type LibraryCategory, type LibraryItem } from "@/state/library";
import type { MediaItem } from "@/types";

// Panel for one persistent-library category (Uploads / Backgrounds / Extras /
// Transitions). Files added here are kept across sessions; cards drag onto the
// timeline (or double-click to add at the playhead) like the project bin.

const META: Record<LibraryCategory, { title: string; blurb: string }> = {
  uploads: { title: "Uploads", blurb: "Your own video, image, and audio files — kept across sessions." },
  backgrounds: { title: "Universal", blurb: "Files you keep across every project — music, outros, images, and more." },
  extras: { title: "Extras", blurb: "Stickers, overlays, and other extras you upload." },
  transitions: { title: "Transitions", blurb: "Transition clips/overlays you keep on hand." },
};

export function LibraryPanel({ category }: { category: LibraryCategory }) {
  const allItems = useLibrary((s) => s.items);
  const allFolders = useLibrary((s) => s.folders);
  const addFiles = useLibrary((s) => s.addFiles);
  const createFolder = useLibrary((s) => s.createFolder);
  const busy = useLibrary((s) => s.busy);
  // The folder being browsed ("" = top level). Reset when switching tabs.
  const [folder, setFolder] = useState("");
  const [naming, setNaming] = useState<null | { path: string | null }>(null);
  useEffect(() => setFolder(""), [category]);

  // Every folder in this category — explicit ones plus any implied by an
  // item's path (so nothing is ever unreachable).
  const folderPaths = useMemo(() => {
    const set = new Set<string>();
    const add = (p: string) => {
      const parts = p.split("/");
      for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join("/"));
    };
    for (const f of allFolders) if (f.category === category) add(f.path);
    for (const i of allItems) if (i.category === category && i.folder) add(i.folder);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [allFolders, allItems, category]);

  // If the browsed folder vanished (deleted/renamed), fall back to the top.
  useEffect(() => {
    if (folder && !folderPaths.includes(folder)) setFolder("");
  }, [folder, folderPaths]);

  const subfolders = useMemo(
    () =>
      folderPaths.filter((p) =>
        folder ? p.startsWith(`${folder}/`) && !p.slice(folder.length + 1).includes("/") : !p.includes("/"),
      ),
    [folderPaths, folder],
  );
  const items = useMemo(
    () =>
      allItems
        .filter((i) => i.category === category && (i.folder ?? "") === folder)
        .sort((a, b) => b.addedAt - a.addedAt),
    [allItems, category, folder],
  );
  const meta = META[category];
  const totalInCategory = useMemo(() => allItems.filter((i) => i.category === category).length, [allItems, category]);

  const onAdd = async () => {
    const paths = await pickMediaFiles();
    await addFiles(paths, category, folder || undefined);
  };

  const crumbs = folder ? folder.split("/") : [];
  const empty = items.length === 0 && subfolders.length === 0;

  return (
    <div className="flex flex-col h-full">
      <div className="min-h-12 shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2 border-b border-we-border whitespace-nowrap">
        <button
          onClick={onAdd}
          disabled={busy}
          className="inline-flex items-center gap-1.5 text-we-teal text-sm font-medium hover:text-we-tealHover disabled:opacity-50"
        >
          <Plus className="w-4 h-4" />
          {busy ? "Importing…" : "Add files"}
        </button>
        <button
          onClick={() => setNaming({ path: null })}
          className="inline-flex items-center gap-1.5 text-we-ink text-sm hover:text-we-teal"
          title={folder ? `New folder inside ${folder}` : "New folder"}
        >
          <FolderPlus className="w-4 h-4" />
          New folder
        </button>
        <div className="ml-auto flex items-center gap-3 min-w-0">
          <ColumnsSlider />
          <div className="text-[11px] text-we-muted truncate" title={meta.blurb}>
            {meta.title}
          </div>
        </div>
      </div>

      {folder && (
        <nav className="shrink-0 flex items-center gap-1 px-4 py-2 text-xs border-b border-we-border overflow-x-auto">
          <button
            onClick={() => setFolder("")}
            data-library-folder=""
            title={`Open ${meta.title} — or drop a file here to move it out of folders`}
            className="text-we-muted hover:text-we-teal shrink-0 rounded px-1 -mx-1 data-[drop-hover]:ring-2 data-[drop-hover]:ring-we-teal data-[drop-hover]:text-we-teal"
          >
            {meta.title}
          </button>
          {crumbs.map((name, i) => {
            const path = crumbs.slice(0, i + 1).join("/");
            const last = i === crumbs.length - 1;
            return (
              <span key={path} className="inline-flex items-center gap-1 shrink-0">
                <ChevronRight className="w-3 h-3 text-we-muted" />
                <button
                  onClick={() => setFolder(path)}
                  data-library-folder={path}
                  className={`rounded px-1 -mx-1 data-[drop-hover]:ring-2 data-[drop-hover]:ring-we-teal ${last ? "text-we-ink font-medium" : "text-we-muted hover:text-we-teal"}`}
                >
                  {name}
                </button>
              </span>
            );
          })}
        </nav>
      )}

      <div className="flex-1 min-h-0 overflow-auto p-4">
        {naming && naming.path === null && (
          <div className="mb-3">
            <FolderNameInput
              initial=""
              placeholder="Folder name"
              onDone={(name) => {
                setNaming(null);
                if (name) {
                  const created = createFolder(category, folder, name);
                  if (created) setFolder(created);
                }
              }}
            />
          </div>
        )}
        {empty && !folder && totalInCategory === 0 && subfolders.length === 0 ? (
          <EmptyLibrary blurb={meta.blurb} onAdd={onAdd} />
        ) : empty ? (
          <div className="text-sm text-we-muted text-center py-10">
            This folder is empty. Add files here, or drag a file onto a folder (or right-click it → Move to).
          </div>
        ) : (
          <LibraryGrid>
            {subfolders.map((p) => (
              <FolderCard
                key={p}
                category={category}
                path={p}
                count={allItems.filter((i) => i.category === category && (i.folder === p || i.folder?.startsWith(`${p}/`))).length}
                onOpen={() => setFolder(p)}
              />
            ))}
            {items.map((item) => (
              <LibraryCard key={item.id} item={item} folders={folderPaths} />
            ))}
          </LibraryGrid>
        )}
      </div>
    </div>
  );
}

function FolderNameInput({
  initial,
  placeholder,
  onDone,
}: {
  initial: string;
  placeholder?: string;
  onDone: (name: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name && name.trim() ? name.trim() : null);
  };
  return (
    <input
      ref={ref}
      value={value}
      placeholder={placeholder}
      maxLength={60}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") finish(value);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={() => finish(value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="we-input w-full text-xs py-1"
    />
  );
}

function FolderCard({
  category,
  path,
  count,
  onOpen,
}: {
  category: LibraryCategory;
  path: string;
  count: number;
  onOpen: () => void;
}) {
  const renameFolder = useLibrary((s) => s.renameFolder);
  const deleteFolder = useLibrary((s) => s.deleteFolder);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    <div
      data-library-folder={path}
      className="group select-none rounded-lg border border-we-border overflow-hidden bg-we-panel hover:shadow-md hover:border-we-teal/60 transition cursor-pointer data-[drop-hover]:ring-2 data-[drop-hover]:ring-we-teal data-[drop-hover]:border-we-teal"
      title={`${name} — click to open, drop files on it to move them in, right-click for options`}
      onDoubleClick={onOpen}
      onClick={(e) => {
        if (e.detail === 1 && !renaming) onOpen();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="aspect-video grid place-items-center bg-we-hover/40">
        <Folder className="w-10 h-10 text-we-teal" />
      </div>
      <div className="px-2 py-1.5 text-xs text-we-ink flex items-center gap-1">
        {renaming ? (
          <FolderNameInput
            initial={name}
            onDone={(n) => {
              setRenaming(false);
              if (n) renameFolder(category, path, n);
            }}
          />
        ) : (
          <>
            <span className="truncate flex-1">{name}</span>
            <span className="text-[10px] text-we-muted tabular-nums">{count}</span>
          </>
        )}
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <ContextMenuItem icon={Folder} onSelect={onOpen}>Open</ContextMenuItem>
          <ContextMenuItem icon={Pencil} onSelect={() => setRenaming(true)}>Rename</ContextMenuItem>
          <ContextMenuItem icon={Trash2} danger onSelect={() => deleteFolder(category, path)}>
            Delete folder (keep files)
          </ContextMenuItem>
        </ContextMenu>
      )}
    </div>
  );
}

// Clone a stored library MediaItem into the current project with a fresh id so
// each project owns its own media entry (the library keeps the original).
function cloneForProject(media: MediaItem): MediaItem {
  return { ...media, id: crypto.randomUUID(), importedAt: Date.now() };
}

function LibraryCard({ item, folders }: { item: LibraryItem; folders: string[] }) {
  const removeItem = useLibrary((s) => s.removeItem);
  const moveItem = useLibrary((s) => s.moveItem);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const media = item.media;
  const here = item.folder ?? "";

  const onDragStart = (e: React.MouseEvent) => {
    startDragWithSource(e, {
      kind: media.kind,
      label: media.name,
      resolve: async () => {
        const fresh = cloneForProject(media);
        useEditor.getState().addMedia(fresh);
        return fresh;
      },
      dropOnFolder: (path) => {
        if (path !== here) moveItem(item.id, path);
      },
    });
  };

  const addAtPlayhead = () => {
    const state = useEditor.getState();
    const target = findTrackForMedia(media.kind, state.tracks);
    if (!target) {
      console.warn(`No compatible track for ${media.kind}; add a track first.`);
      return;
    }
    const fresh = cloneForProject(media);
    state.addMedia(fresh);
    state.addClip(makeClipFromMedia(fresh, target.id, state.playheadSec));
  };

  return (
    <div
      className="group select-none rounded-lg border border-we-border overflow-hidden bg-we-panel hover:shadow-md transition-shadow cursor-grab active:cursor-grabbing"
      title={`${media.name} — drag to a track or onto a folder, or double-click to add at playhead`}
      onMouseDown={(e) => {
        if (e.button === 0) onDragStart(e);
      }}
      onDoubleClick={addAtPlayhead}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="aspect-video bg-slate-900 grid place-items-center relative overflow-hidden pointer-events-none">
        {media.thumbnail ? (
          <img src={media.thumbnail} alt="" draggable={false} className="w-full h-full object-cover" />
        ) : (
          <KindIcon kind={media.kind} />
        )}
        {media.durationSec != null && (
          <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/70 text-white text-[10px] tabular-nums">
            {formatDuration(media.durationSec)}
          </span>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation();
            removeItem(item.id);
          }}
          draggable={false}
          className="absolute top-1 right-1 px-1 py-1 rounded text-[10px] bg-black/60 text-white opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto transition-opacity hover:bg-red-600"
          title="Remove from library"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      </div>
      <div className="px-2 py-1.5 text-xs text-we-ink truncate">{media.name}</div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          <ContextMenuItem icon={Plus} onSelect={addAtPlayhead}>Add at playhead</ContextMenuItem>
          {here && (
            <ContextMenuItem icon={FolderInput} onSelect={() => moveItem(item.id, "")}>
              Move to top level
            </ContextMenuItem>
          )}
          {folders
            .filter((f) => f !== here)
            .map((f) => (
              <ContextMenuItem key={f} icon={FolderInput} onSelect={() => moveItem(item.id, f)}>
                Move to {f.split("/").join(" › ")}
              </ContextMenuItem>
            ))}
          <ContextMenuItem icon={Trash2} danger onSelect={() => removeItem(item.id)}>
            Remove from library
          </ContextMenuItem>
        </ContextMenu>
      )}
    </div>
  );
}

function KindIcon({ kind }: { kind: MediaItem["kind"] }) {
  const Icon = kind === "video" ? Film : kind === "audio" ? Music : ImageIcon;
  return <Icon className="w-8 h-8 text-we-muted" />;
}

function EmptyLibrary({ blurb, onAdd }: { blurb: string; onAdd: () => void }) {
  return (
    <button
      onClick={onAdd}
      className="w-full h-full min-h-[240px] rounded-lg border-2 border-dashed border-we-border grid place-items-center text-we-muted hover:border-we-teal/60 hover:text-we-teal transition-colors"
    >
      <div className="flex flex-col items-center gap-3 px-6 text-center">
        <Upload className="w-8 h-8" />
        <p className="text-sm">{blurb}</p>
        <span className="text-xs">Click to add files</span>
      </div>
    </button>
  );
}
