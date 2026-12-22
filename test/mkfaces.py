# Builds two synthetic test videos with real face pixels (needs opencv-python-headless and scikit-image).
import cv2, numpy as np, subprocess, sys, os
D=sys.argv[1]
from skimage import data
im = cv2.cvtColor(data.astronaut(), cv2.COLOR_RGB2BGR)
face = im[0:230, 120:360]        # head and shoulders
face = cv2.resize(face, (300, 288))
W,H,fps,dur=1280,720,25,12
out=os.path.join(D,'faces_raw.avi')
vw=cv2.VideoWriter(out,cv2.VideoWriter_fourcc(*'MJPG'),fps,(W,H))
rng=np.random.default_rng(1)
for n in range(fps*dur):
    t=n/fps
    f=np.full((H,W,3),(60,70,80),np.uint8)
    # person A left (x=250), person B right (x=950). A speaks t<6, B speaks after
    for cx,speaks in ((250, t<6),(950, t>=6)):
        p=face.copy()
        if speaks:
            # animate mouth region: strong flicker
            m=p[190:250,100:200]; k=0.5+0.5*np.sin(t*18); p[190:250,100:200]=(m*(0.45+0.55*k)).astype(np.uint8)
        x0=cx-150; y0=200
        f[y0:y0+288,x0:x0+300]=p
    vw.write(f)
vw.release()
subprocess.run(['ffmpeg','-y','-loglevel','error','-i',out,'-c:v','libx264','-pix_fmt','yuv420p',os.path.join(D,'faces2.mp4')],check=True)
# single moving face: left to right
vw=cv2.VideoWriter(os.path.join(D,'one_raw.avi'),cv2.VideoWriter_fourcc(*'MJPG'),fps,(W,H))
for n in range(fps*dur):
    t=n/fps; f=np.full((H,W,3),(60,70,80),np.uint8)
    cx=int(200+ (W-400)*t/dur); f[200:488,cx-150:cx+150]=face; vw.write(f)
vw.release()
subprocess.run(['ffmpeg','-y','-loglevel','error','-i',os.path.join(D,'one_raw.avi'),'-c:v','libx264','-pix_fmt','yuv420p',os.path.join(D,'face1.mp4')],check=True)
