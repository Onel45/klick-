"""Local speech-to-text for Klick. Usage: faster_whisper_cli.py AUDIO MODEL LANGUAGE|auto DEVICE
Prints JSON lines: {"type":"progress","pct":0.4} ... {"type":"result","language":"en","words":[...],"segments":[...]}
"""
import json
import sys

from faster_whisper import WhisperModel

audio, model_name, lang, device = sys.argv[1:5]
compute = "int8" if device == "cpu" else "float16"
model = WhisperModel(model_name, device=device, compute_type=compute)
segments, info = model.transcribe(
    audio,
    language=None if lang in ("", "auto") else lang,
    word_timestamps=True,
    vad_filter=True,
    beam_size=3,
)
duration = max(info.duration or 0, 0.001)
words, segs = [], []
for seg in segments:
    segs.append({"s": round(seg.start, 3), "e": round(seg.end, 3), "t": seg.text.strip()})
    for w in seg.words or []:
        t = w.word.strip()
        if t:
            words.append({"w": t, "s": round(w.start, 3), "e": round(w.end, 3)})
    print(json.dumps({"type": "progress", "pct": min(0.99, seg.end / duration)}), flush=True)
print(json.dumps({"type": "result", "language": info.language, "words": words, "segments": segs}), flush=True)
