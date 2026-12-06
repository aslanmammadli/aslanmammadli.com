"""Avatar lip sync on Modal (account azemammadli).

Text -> Kokoro voice -> MuseTalk 1.5 lip sync over one of the emotion clips -> mp4.
Deploy from the VPS:  bash server/avatar/modal/deploy.sh
"""
import io
import os
import subprocess
import tempfile
from pathlib import Path

import modal

APP = "avatar-lipsync"
HERE = Path(__file__).parent
CLIPS = HERE.parent.parent.parent / "site" / "avatar" / "lab" / "clips"
# each avatar: its voice and its clips (all clips start and end on the same frame)
AVATARS = {
    "atlas": {"voice": "am_michael",
              "clips": ["idle1", "idle2", "smile", "laugh", "nod", "think", "curious", "surprised"]},
    "sonia": {"voice": "af_heart", "clips": ["listen", "smile", "nod", "think"]},
}
DEFAULT = "atlas"

app = modal.App(APP)
cache = modal.Volume.from_name("avatar-cache", create_if_missing=True)
secret = modal.Secret.from_dict({"AVATAR_SECRET": os.environ.get("AVATAR_SECRET", "")})

# ---------- voice (CPU) ----------
tts_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("espeak-ng")
    .pip_install("kokoro==0.9.4", "misaki[en]", "soundfile", "numpy")
    .run_commands("python -c \"from kokoro import KPipeline; KPipeline(lang_code='a')\"")
)


@app.cls(image=tts_image, cpu=4, memory=4096, scaledown_window=300)
class Voice:
    @modal.enter()
    def load(self):
        from kokoro import KPipeline
        self.pipe = KPipeline(lang_code="a")

    @modal.method()
    def speak(self, text: str, voice: str = "af_heart") -> bytes:
        import numpy as np
        import soundfile as sf
        parts = [a.numpy() if hasattr(a, "numpy") else a for _, _, a in self.pipe(text, voice=voice, speed=0.95)]
        audio = np.concatenate(parts) if parts else np.zeros(2400, dtype="float32")
        buf = io.BytesIO()
        sf.write(buf, audio, 24000, format="WAV")
        return buf.getvalue()


# ---------- lip sync (GPU) ----------
MT = "/musetalk"
gpu_image = (
    modal.Image.from_registry("nvidia/cuda:11.8.0-cudnn8-runtime-ubuntu22.04", add_python="3.11")
    .apt_install("git", "ffmpeg", "libgl1", "libglib2.0-0", "wget")
    .pip_install("torch==2.0.1", "torchvision==0.15.2", "torchaudio==2.0.2",
                 index_url="https://download.pytorch.org/whl/cu118")
    .pip_install("diffusers==0.30.2", "accelerate==0.28.0", "numpy==1.23.5", "opencv-python==4.9.0.80",
                 "soundfile==0.12.1", "transformers==4.39.2", "huggingface_hub==0.30.2", "librosa==0.11.0",
                 "einops==0.8.1", "omegaconf", "ffmpeg-python", "moviepy==1.0.3", "gdown", "requests",
                 "imageio[ffmpeg]", "openmim", "fastapi[standard]")
    .pip_install("cython", "setuptools<70", "wheel")
    .run_commands(
        "pip install --no-build-isolation chumpy xtcocotools",
        "mim install mmengine 'mmcv==2.0.1' 'mmdet==3.1.0' 'mmpose==1.1.0'",
        f"git clone --depth 1 https://github.com/TMElyralab/MuseTalk {MT}",
        # play clips forward only (they loop seamlessly); MuseTalk ping-pongs them by default
        f"sed -i 's/ + frame_list\\[::-1\\]//; s/ + coord_list\\[::-1\\]//; s/ + input_latent_list\\[::-1\\]//' {MT}/scripts/realtime_inference.py",
        f"! grep -n '\\[::-1\\]' {MT}/scripts/realtime_inference.py",
        f"cd {MT} && mkdir -p models/musetalkV15 models/dwpose models/face-parse-bisent models/sd-vae models/whisper",
        f"cd {MT} && huggingface-cli download TMElyralab/MuseTalk --local-dir models --include 'musetalkV15/musetalk.json' 'musetalkV15/unet.pth'",
        f"cd {MT} && huggingface-cli download stabilityai/sd-vae-ft-mse --local-dir models/sd-vae --include config.json diffusion_pytorch_model.bin",
        f"cd {MT} && huggingface-cli download openai/whisper-tiny --local-dir models/whisper --include config.json pytorch_model.bin preprocessor_config.json",
        f"cd {MT} && huggingface-cli download yzd-v/DWPose --local-dir models/dwpose --include dw-ll_ucoco_384.pth",
        f"cd {MT} && gdown 154JgKpzCPW82qINcVieuPH3fZ2e0P812 -O models/face-parse-bisent/79999_iter.pth",
        f"cd {MT} && wget -q https://download.pytorch.org/models/resnet18-5c106cde.pth -O models/face-parse-bisent/resnet18-5c106cde.pth",
        # mmcv/mmpose deps pull numpy 2.x, which breaks opencv and torch 2.0: pin back
        "pip install 'numpy==1.23.5' 'opencv-python==4.9.0.80' 'matplotlib==3.7.5' 'contourpy==1.2.1'",
        "python -c 'import cv2, numpy, torch, matplotlib.pyplot; from mmpose.apis import inference_topdown; print(numpy.__version__, cv2.__version__, matplotlib.__version__)'",
    )
    .add_local_dir(str(CLIPS), "/clips", ignore=["*.jpg"])
)


@app.cls(image=gpu_image, gpu="A10G", volumes={f"{MT}/results": cache}, timeout=1800,
         scaledown_window=600, secrets=[secret])
class Lipsync:
    @modal.enter()
    def load(self):
        import argparse
        import sys
        import torch
        os.chdir(MT)
        sys.path.insert(0, MT)
        import scripts.realtime_inference as rt
        from musetalk.utils.utils import load_all_model
        from musetalk.utils.audio_processor import AudioProcessor
        from musetalk.utils.face_parsing import FaceParsing
        from transformers import WhisperModel

        rt.args = argparse.Namespace(
            version="v15", ffmpeg_path="", gpu_id=0, vae_type="sd-vae",
            unet_config="./models/musetalkV15/musetalk.json", unet_model_path="./models/musetalkV15/unet.pth",
            whisper_dir="./models/whisper", bbox_shift=0, result_dir="./results", extra_margin=10, fps=25,
            audio_padding_length_left=2, audio_padding_length_right=2, batch_size=20, output_vid_name=None,
            use_saved_coord=False, saved_coord=False, parsing_mode="jaw",
            left_cheek_width=90, right_cheek_width=90, skip_save_images=False,
        )
        device = torch.device("cuda")
        vae, unet, pe = load_all_model(unet_model_path=rt.args.unet_model_path, vae_type="sd-vae",
                                       unet_config=rt.args.unet_config, device=device)
        rt.device = device
        rt.timesteps = torch.tensor([0], device=device)
        rt.pe = pe.half().to(device)
        vae.vae = vae.vae.half().to(device)
        unet.model = unet.model.half().to(device)
        rt.vae, rt.unet = vae, unet
        rt.audio_processor = AudioProcessor(feature_extractor_path=rt.args.whisper_dir)
        rt.weight_dtype = unet.model.dtype
        w = WhisperModel.from_pretrained(rt.args.whisper_dir).to(device=device, dtype=rt.weight_dtype).eval()
        w.requires_grad_(False)
        rt.whisper = w

        # read avatar frames from the volume in parallel (one by one took ~2.5 min per face)
        import cv2
        from concurrent.futures import ThreadPoolExecutor
        pool = ThreadPoolExecutor(48)
        def read_imgs(paths):
            return list(pool.map(cv2.imread, paths))
        rt.read_imgs = read_imgs

        # warm up CUDA and the audio path so the first sentence is not slow
        import numpy as np, soundfile as sf
        warm = "/tmp/warm.wav"
        sf.write(warm, np.zeros(16000, dtype="float32"), 16000)
        feats, librosa_len = rt.audio_processor.get_audio_feature(warm, weight_dtype=rt.weight_dtype)
        rt.audio_processor.get_whisper_chunk(feats, device, rt.weight_dtype, rt.whisper, librosa_len,
                                             fps=24, audio_padding_length_left=2, audio_padding_length_right=2)
        rt.fp = FaceParsing(left_cheek_width=90, right_cheek_width=90)
        self.rt = rt
        self.avatars = {}
        # load the default avatar's faces now, so a warm container answers in seconds
        for c in AVATARS[DEFAULT]["clips"]:
            path = Path(f"{MT}/results/v15/avatars/{DEFAULT}_{c}/latents.pt")
            if path.exists():
                self.avatar(DEFAULT, c)

    def avatar(self, who: str, clip: str):
        key = f"{who}_{clip}"
        if key not in self.avatars:
            path = Path(f"{MT}/results/v15/avatars/{key}/latents.pt")
            ready = path.exists()
            if not ready and path.parent.exists():
                import shutil
                shutil.rmtree(path.parent)  # half-made avatar from a failed run
            self.avatars[key] = self.rt.Avatar(avatar_id=key, video_path=f"/clips/{who}/{clip}.mp4",
                                               bbox_shift=0, batch_size=20, preparation=not ready)
            if not ready:
                cache.commit()
        return self.avatars[key]

    @modal.method()
    def ping(self):
        return "warm"

    @modal.method()
    def prepare(self, who: str = DEFAULT):
        for c in AVATARS[who]["clips"]:
            self.avatar(who, c)
        return "ok"

    @modal.method()
    def render(self, wav: bytes, who: str = DEFAULT, clip: str = "") -> bytes:
        who = who if who in AVATARS else DEFAULT
        clips = AVATARS[who]["clips"]
        clip = clip if clip in clips else clips[0]
        av = self.avatar(who, clip)
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "in.wav"
            src.write_bytes(wav)
            name = "out_" + next(tempfile._get_candidate_names())
            av.inference(str(src), name, 24, False)
            out = Path(av.video_out_path) / f"{name}.mp4"
            web = Path(d) / "web.mp4"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(out), "-c:v", "libx264", "-preset", "veryfast",
                            "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", str(web)],
                           check=True)
            out.unlink(missing_ok=True)
            return web.read_bytes()


# ---------- web endpoint ----------
web_image = modal.Image.debian_slim().pip_install("fastapi[standard]")


@app.function(image=web_image, secrets=[secret], timeout=600)
@modal.asgi_app()
def api():
    import time
    from fastapi import FastAPI, Header, HTTPException
    from fastapi.responses import Response

    web = FastAPI()

    @web.post("/say")
    def say_route(body: dict, x_avatar_secret: str = Header(default="")):
        if not os.environ.get("AVATAR_SECRET") or x_avatar_secret != os.environ["AVATAR_SECRET"]:
            raise HTTPException(401, "unauthorized")
        text = str(body.get("text", "")).strip()[:400]
        if not text:
            raise HTTPException(400, "text required")
        t0 = time.time()
        who = str(body.get("avatar") or DEFAULT)
        who = who if who in AVATARS else DEFAULT
        wav = Voice().speak.remote(text, str(body.get("voice") or AVATARS[who]["voice"]))
        t1 = time.time()
        mp4 = Lipsync().render.remote(wav, who, str(body.get("emotion") or ""))
        t2 = time.time()
        return Response(mp4, media_type="video/mp4",
                        headers={"X-Timing": f"voice={t1-t0:.1f}s lipsync={t2-t1:.1f}s"})

    @web.post("/warm")
    def warm_route(x_avatar_secret: str = Header(default="")):
        if not os.environ.get("AVATAR_SECRET") or x_avatar_secret != os.environ["AVATAR_SECRET"]:
            raise HTTPException(401, "unauthorized")
        Lipsync().ping.spawn()
        Voice().speak.spawn("hi", "am_michael")
        return {"ok": True}

    @web.get("/health")
    def health():
        return {"ok": True}

    return web


@app.local_entrypoint()
def warm():
    print(Lipsync().prepare.remote(DEFAULT))
