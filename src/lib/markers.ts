import { clipTimeAt, sourceSpan } from "@/lib/clips";
import type { Clip, Marker, MediaItem, ProjectMeta } from "@/types";

// Markers that came out of a recording (OBS, #69) belong to the clip they were
// made from and move along with it (#74). Each remembers its moment in the
// source file, so moving, trimming, splitting or re-timing the clip all leave
// it on the same frame.

/** Where a clip's source moment falls on the timeline. */
function timelineSec(clip: Clip, sourceSec: number): number {
  return Math.max(0, clip.startSec + clipTimeAt(clip, sourceSec - clip.sourceInSec));
}

function covers(clip: Clip, sourceSec: number): boolean {
  const at = sourceSec - clip.sourceInSec;
  return at >= -1e-6 && at < sourceSpan(clip) + 1e-6;
}

function bySec(a: Marker, b: Marker): number {
  return a.sec - b.sec;
}

/**
 * The project with the markers saved in `clip`'s file added where they fall on
 * the timeline. Only when the file's first clip is placed, so using the same
 * recording again doesn't scatter copies of them around. Markers left behind
 * when an earlier clip of the file was deleted are picked up again.
 */
export function withRecordedMarkers(
  project: ProjectMeta,
  clips: Record<string, Clip>,
  media: MediaItem[],
  clip: Clip,
): ProjectMeta {
  if (clip.kind === "text") return project;
  const chapters = media.find((m) => m.id === clip.mediaId)?.chapters;
  if (!chapters?.length) return project;
  if (Object.values(clips).some((c) => c.kind !== "text" && c.mediaId === clip.mediaId)) return project;
  const markers = [...(project.markers ?? [])];
  for (const ch of chapters) {
    if (!covers(clip, ch.sec)) continue;
    const link = { sec: timelineSec(clip, ch.sec), clipId: clip.id, mediaId: clip.mediaId, sourceSec: ch.sec };
    const left = markers.findIndex(
      (m) =>
        (m.mediaId === clip.mediaId && m.sourceSec === ch.sec) ||
        (!m.clipId && m.label === ch.label && Math.abs(m.sec - link.sec) < 0.01),
    );
    if (left >= 0) markers[left] = { ...markers[left], ...link };
    else markers.push({ id: crypto.randomUUID(), label: ch.label, ...link });
  }
  return { ...project, markers: markers.sort(bySec) };
}

/**
 * The project after its clips changed from `before` to `after`: every marker
 * tied to a clip goes where that clip took it. When the clip was cut, the
 * marker goes to the piece that has its moment.
 */
export function followClips(
  project: ProjectMeta,
  before: Record<string, Clip>,
  after: Record<string, Clip>,
): ProjectMeta {
  const markers = project.markers;
  if (!markers?.some((m) => m.clipId)) return project;
  let changed = false;
  const next = markers.map((m) => {
    if (!m.clipId || m.sourceSec == null) return m;
    let clip = after[m.clipId];
    if (!clip || (clip === before[m.clipId])) return m;
    if (!covers(clip, m.sourceSec)) {
      const piece = Object.values(after).find(
        (c) => !before[c.id] && c.kind !== "text" && c.mediaId === m.mediaId && covers(c, m.sourceSec!),
      );
      if (piece) clip = piece;
    }
    const sec = timelineSec(clip, m.sourceSec);
    if (clip.id === m.clipId && Math.abs(sec - m.sec) < 1e-9) return m;
    changed = true;
    return { ...m, clipId: clip.id, sec };
  });
  return changed ? { ...project, markers: next.sort(bySec) } : project;
}

/**
 * Tie markers from a project saved before they followed clips to the clip they
 * still line up with. Ones whose clip has already been moved stay as they are.
 */
export function linkOldMarkers(
  project: ProjectMeta,
  clips: Record<string, Clip>,
  media: MediaItem[],
): ProjectMeta {
  if (!project.markers?.some((m) => !m.clipId)) return project;
  const spots: Marker[] = [];
  for (const c of Object.values(clips)) {
    if (c.kind === "text") continue;
    for (const ch of media.find((m) => m.id === c.mediaId)?.chapters ?? []) {
      if (!covers(c, ch.sec)) continue;
      spots.push({ id: "", label: ch.label, sec: timelineSec(c, ch.sec), clipId: c.id, mediaId: c.mediaId, sourceSec: ch.sec });
    }
  }
  if (spots.length === 0) return project;
  return {
    ...project,
    markers: project.markers.map((m) => {
      const spot = m.clipId ? undefined : spots.find((s) => s.label === m.label && Math.abs(s.sec - m.sec) < 0.01);
      return spot ? { ...m, clipId: spot.clipId, mediaId: spot.mediaId, sourceSec: spot.sourceSec } : m;
    }),
  };
}
