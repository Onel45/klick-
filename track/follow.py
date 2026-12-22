#!/usr/bin/env python3
"""Face and active-speaker tracking for Klick.

Usage: follow.py VIDEO START LEN ASPECT   (ASPECT = output width / height)
Prints one JSON line: {"faces": n, "speakers": n, "coverage": 0..1, "keys": [[t, fx, fy], ...]}
t is seconds from START. fx, fy (0..1) are where the crop window sits inside the picture, ready for
ffmpeg's crop (x = (in_w - out_w) * fx).

Method: Haar face detection about five times a second, faces linked over time, and the speaker is the
face whose mouth area changes the most. The virtual camera pans with a dead zone so it does not jitter.
"""
import json, sys
import cv2
import numpy as np

STEP = 0.2            # seconds between detections
DET_W = 640           # detect on a frame this wide


def load(name):
    c = cv2.CascadeClassifier(cv2.data.haarcascades + name)
    if c.empty():
        raise SystemExit('missing cascade ' + name)
    return c


FRONT = load('haarcascade_frontalface_alt2.xml')
PROFILE = load('haarcascade_profileface.xml')


def detect(gray):
    gray = cv2.equalizeHist(gray)
    h = gray.shape[0]
    mn = max(20, int(h * 0.05))
    boxes = list(FRONT.detectMultiScale(gray, 1.1, 5, minSize=(mn, mn)))
    if not boxes:
        for g, flip in ((gray, False), (cv2.flip(gray, 1), True)):
            for b in PROFILE.detectMultiScale(g, 1.15, 5, minSize=(mn, mn)):
                x, y, w, hh = [int(v) for v in b]
                if flip:
                    x = gray.shape[1] - x - w
                boxes.append((x, y, w, hh))
    # drop boxes inside bigger ones
    out = []
    for b in sorted(boxes, key=lambda b: -b[2] * b[3]):
        cx, cy = b[0] + b[2] / 2, b[1] + b[3] / 2
        if not any(o[0] < cx < o[0] + o[2] and o[1] < cy < o[1] + o[3] for o in out):
            out.append(tuple(int(v) for v in b))
    return out


class Track:
    nid = 0

    def __init__(self, b, t):
        Track.nid += 1
        self.id = Track.nid
        self.box = np.array(b, dtype=float)   # x, y, w, h in detection pixels (smoothed)
        self.seen = t
        self.patch = None
        self.motion = 0.0

    def update(self, b, t, gray):
        self.box = 0.6 * self.box + 0.4 * np.array(b, dtype=float)
        self.seen = t
        x, y, w, h = self.box
        # mouth area: lower middle of the face
        x0, x1 = int(x + 0.25 * w), int(x + 0.75 * w)
        y0, y1 = int(y + 0.62 * h), int(y + 0.95 * h)
        H, W = gray.shape
        x0, x1, y0, y1 = max(0, x0), min(W, x1), max(0, y0), min(H, y1)
        if x1 - x0 < 4 or y1 - y0 < 4:
            return
        p = cv2.resize(gray[y0:y1, x0:x1], (24, 12), interpolation=cv2.INTER_AREA).astype(np.float32)
        p = (p - p.mean()) / (p.std() + 8.0)
        if self.patch is not None:
            m = float(np.abs(p - self.patch).mean())
            self.motion = 0.65 * self.motion + 0.35 * m
        self.patch = p


def rdp(pts, eps):
    if len(pts) < 3:
        return pts
    a, b = np.array(pts[0]), np.array(pts[-1])
    best, idx = 0, 0
    for i in range(1, len(pts) - 1):
        # vertical distance in each channel against linear interpolation in time
        f = (pts[i][0] - a[0]) / max(1e-9, b[0] - a[0])
        d = max(abs(pts[i][1] - (a[1] + f * (b[1] - a[1]))), abs(pts[i][2] - (a[2] + f * (b[2] - a[2]))))
        if d > best:
            best, idx = d, i
    if best <= eps:
        return [pts[0], pts[-1]]
    return rdp(pts[:idx + 1], eps)[:-1] + rdp(pts[idx:], eps)


def main():
    path, start, length, aspect = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), float(sys.argv[4])
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise SystemExit('cannot open video')
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    cap.set(cv2.CAP_PROP_POS_MSEC, start * 1000.0)
    sw, sh = cap.get(cv2.CAP_PROP_FRAME_WIDTH), cap.get(cv2.CAP_PROP_FRAME_HEIGHT)
    src_aspect = sw / sh
    if src_aspect >= aspect:
        cw, ch = aspect / src_aspect, 1.0
    else:
        cw, ch = 1.0, src_aspect / aspect

    tracks, active, active_since, last_switch = [], None, -9.0, -9.0
    cam = None
    keys, with_face, samples, max_faces, speakers, recs = [], 0, 0, 0, set(), []
    n_frames = int(length * fps)
    every = max(1, int(round(STEP * fps)))
    dt = every / fps
    target = None
    for i in range(0, n_frames, every):
        ok = False
        for _ in range(every - 1):
            if not cap.grab():
                break
        else:
            ok, frame = cap.read()
        if not ok:
            break
        t = i / fps
        scale = DET_W / frame.shape[1] if frame.shape[1] > DET_W else 1.0
        small = cv2.resize(frame, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA) if scale != 1.0 else frame
        gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
        boxes = detect(gray)
        samples += 1
        max_faces = max(max_faces, len(boxes))
        # link detections to tracks
        used = set()
        for b in sorted(boxes, key=lambda b: -b[2]):
            cx, cy = b[0] + b[2] / 2, b[1] + b[3] / 2
            best, bd = None, 1e9
            for tr in tracks:
                if tr.id in used or t - tr.seen > 1.5:
                    continue
                d = np.hypot(tr.box[0] + tr.box[2] / 2 - cx, tr.box[1] + tr.box[3] / 2 - cy)
                if d < bd and d < 1.3 * max(tr.box[2], b[2]):
                    best, bd = tr, d
            if best is None:
                best = Track(b, t)
                tracks.append(best)
                best.update(b, t, gray)
            else:
                best.update(b, t, gray)
            used.add(best.id)
        live = [tr for tr in tracks if tr.id in used]
        tracks = [tr for tr in tracks if t - tr.seen <= 3.0]
        if live:
            with_face += 1
        recs.append((t, [(tr.id, tr.box.copy(), tr.motion) for tr in live]))
    cap.release()

    # pass 2: choose the speaker, looking a little ahead so the camera is already there when they start talking
    n = len(recs)
    back, ahead = int(round(0.4 / dt)), int(round(0.6 / dt))

    def score(i, tid):
        vals = [m for j in range(max(0, i - back), min(n, i + ahead + 1)) for (k, _, m) in recs[j][1] if k == tid]
        return sum(vals) / len(vals) if vals else 0.0

    for i, (t, live) in enumerate(recs):
        if live:
            cur = next((r for r in live if r[0] == active), None)
            if len(live) == 1:
                cand = live[0]
            else:
                cand = max(live, key=lambda r: (score(i, r[0]), r[1][2]))
            if cur is None:
                if active is not None:
                    last_switch = t
                active, active_since, cur = cand[0], t, cand
            elif cand[0] != cur[0] and score(i, cand[0]) > 1.5 * score(i, cur[0]) + 0.03 and t - active_since >= 1.2:
                active, active_since, last_switch, cur = cand[0], t, t, cand
            speakers.add(cur[0])
            x, y, w, h = cur[1] / scale / np.array([sw, sh, sw, sh])
            target = (x + w / 2, y + h / 2)
        if target is None:
            continue
        if cam is None:
            cam = list(target)
        fast = (t - last_switch) < 0.8
        vmax = 2.5 if fast else 0.3
        for k in range(2):
            err = target[k] - cam[k]
            dz = 0.035 if k == 0 else 0.06
            if abs(err) > dz:
                step = min(abs(err) - dz * 0.5, vmax * dt)
                cam[k] += step if err > 0 else -step
        fx = (cam[0] - cw / 2) / (1 - cw) if cw < 0.999 else 0.5
        fy = (cam[1] - 0.38 * ch) / (1 - ch) if ch < 0.999 else 0.5
        keys.append([round(t, 2), round(min(1, max(0, fx)), 4), round(min(1, max(0, fy)), 4)])
    if keys:
        keys = rdp(keys, 0.006)
    print(json.dumps({'faces': max_faces, 'speakers': len(speakers), 'coverage': round(with_face / samples, 3) if samples else 0, 'keys': keys}))


main()
