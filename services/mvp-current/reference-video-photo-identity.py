"""Exact, versioned, conservative photo identity from already-authorized file bytes."""
import hashlib
import io
import json
import struct
import sys
import warnings

from PIL import Image, ImageFile, ImageOps

Image.MAX_IMAGE_PIXELS = 36_000_000
ImageFile.LOAD_TRUNCATED_IMAGES = False
warnings.simplefilter("error", Image.DecompressionBombWarning)
FORMATS = {"image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WEBP"}
LIMIT = 30 * 1024 * 1024

def png_color_extensions(data):
    result = []
    at = 8
    while at + 12 <= len(data):
        n = struct.unpack_from(">I", data, at)[0]
        end = at + n + 12
        if end > len(data):
            raise ValueError("bad PNG chunk")
        kind = data[at + 4:at + 8]
        if kind in (b"cICP", b"mDCV", b"cLLI"):
            result.append([kind.decode("ascii"), hashlib.sha256(data[at + 8:end - 4]).hexdigest()])
        at = end
        if kind == b"IEND":
            break
    return result

def fingerprint(data, mime):
    expected = FORMATS[mime]
    with Image.open(io.BytesIO(data), formats=[expected]) as im:
        if im.format != expected or im.width * im.height > 36_000_000 or getattr(im, "n_frames", 1) != 1:
            raise ValueError("unsupported image")
        im.verify()
    with Image.open(io.BytesIO(data), formats=[expected]) as im:
        im.load()
        exif = im.getexif()
        orientation = exif.get(274, 1)
        if not isinstance(orientation, int) or not 1 <= orientation <= 8:
            raise ValueError("unsupported orientation")
        colorspace = exif.get_ifd(34665).get(40961, exif.get(40961, 1))
        info = im.info
        # Preserve differing color interpretation rather than infer equivalence from a profile.
        metadata = {}
        if colorspace != 1:
            metadata["exifColorSpace"] = colorspace
        if "icc_profile" in info:
            profile = info["icc_profile"]
            if not isinstance(profile, bytes) or not profile:
                raise ValueError("bad profile")
            metadata["iccSha256"] = hashlib.sha256(profile).hexdigest()
        for k in ("srgb", "gamma", "chromaticity"):
            if k in info:
                metadata[k] = info[k]
        if expected == "PNG":
            hdr = png_color_extensions(data)
            if hdr:
                metadata["hdr"] = hdr
        if im.mode not in ("1", "L", "LA", "P", "RGB", "RGBA"):
            metadata["sourceMode"] = im.mode
        rgba = ImageOps.exif_transpose(im).convert("RGBA")
        h = hashlib.sha256(b"jewelry-photo-rgba-v1\x00")
        h.update(struct.pack(">II", *rgba.size))
        color = json.dumps(metadata, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")
        h.update(struct.pack(">I", len(color)))
        h.update(color)
        h.update(rgba.tobytes())
        return h.hexdigest()

if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.read(LIMIT + 1)
        if not raw or len(raw) > LIMIT:
            raise ValueError("image size")
        print(fingerprint(raw, sys.argv[1]))
    except Exception:
        sys.exit(2)
