import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { extractAudioTracks } from "@/lib/ffmpeg";
import { isTauri } from "@/lib/platform";
import { useEditor } from "@/state/editor";
import type { MediaItem } from "@/types";

// The preview plays a multi-track video's audio streams from per-stream files
// (an <audio> element only plays a file's default stream). Those files are
// made on import and are local to that computer, so a project opened anywhere
// else (a collaborator's copy, a project moved between PCs, a cleared cache)
// had none: every MIC / Discord / Game clip then played the full muxed mix,
// ignoring which stream it was set to and its volume, while the export read
// the real streams. What you heard while editing wasn't what got exported.
// This makes the files wherever they're missing, so the preview plays exactly
// the streams the export uses.

/** mediaId → the source the files were last made (or checked) for. */
const checked = new Map<string, string>();

async function filesMissing(m: MediaItem): Promise<boolean> {
  const tracks = m.audioTracks ?? [];
  if (tracks.some((t) => !t.filepath)) return true;
  try {
    const found = await Promise.all(tracks.map((t) => invoke<boolean>("path_exists", { path: t.filepath })));
    return found.some((ok) => !ok);
  } catch {
    return false;
  }
}

async function ensure(m: MediaItem): Promise<void> {
  if (m.kind !== "video" || (m.audioTracks?.length ?? 0) <= 1 || m.srcIsProxy) return;
  if (checked.get(m.id) === m.src) return;
  checked.set(m.id, m.src);
  try {
    if (!(await filesMissing(m))) return;
    const extracted = await extractAudioTracks({
      sourcePath: m.src,
      mediaId: `${m.id}/local`,
      trackCount: m.audioTracks!.length,
    });
    const fileByIndex = new Map(extracted.map((e) => [e.index, e.filepath]));
    useEditor.setState((s) => ({
      media: s.media.map((cur) =>
        cur.id !== m.id || cur.src !== m.src || !cur.audioTracks
          ? cur // replaced meanwhile
          : { ...cur, audioTracks: cur.audioTracks.map((t) => ({ ...t, filepath: fileByIndex.get(t.index) ?? t.filepath })) },
      ),
    }));
  } catch (err) {
    checked.delete(m.id); // retry on the next media change
    console.warn("[streamFiles] couldn't split the audio streams of", m.name, err);
  }
}

function scan(): void {
  for (const m of useEditor.getState().media) void ensure(m);
}

/** Desktop: keep per-stream audio files present for every multi-track video. */
export function useLocalStreamFiles(): void {
  useEffect(() => {
    if (!isTauri()) return;
    scan();
    return useEditor.subscribe((s, prev) => {
      if (s.media !== prev.media) scan();
    });
  }, []);
}
