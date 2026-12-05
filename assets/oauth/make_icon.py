# -*- coding: utf-8 -*-
"""生成 OAuth 应用图标：刘看山 + 蓝色渐变圆角底，输出 512/256 两种尺寸（另附带字版）。"""
import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter

SRC = r'D:\Liukanshan_project\idle.gif'
OUT = os.path.dirname(os.path.abspath(__file__))

TOP = (0, 198, 255)      # #00c6ff
BOTTOM = (0, 114, 255)   # #0072ff
FONT = r'C:\Windows\Fonts\msyhbd.ttc'


def gradient(size):
    img = Image.new('RGB', (size, size))
    draw = ImageDraw.Draw(img)
    for y in range(size):
        t = y / max(1, size - 1)
        color = (
            int(TOP[0] + (BOTTOM[0] - TOP[0]) * t),
            int(TOP[1] + (BOTTOM[1] - TOP[1]) * t),
            int(TOP[2] + (BOTTOM[2] - TOP[2]) * t),
        )
        draw.line([(0, y), (size, y)], fill=color)
    return img


def rounded_mask(size, radius):
    mask = Image.new('L', (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return mask


def mascot(size, scale=0.74):
    """取 GIF 第一帧，裁掉透明边，缩放到画布比例"""
    frame = Image.open(SRC)
    frame.seek(0)
    art = frame.convert('RGBA')
    bbox = art.getbbox()
    if bbox:
        art = art.crop(bbox)
    target = int(size * scale)
    ratio = min(target / art.width, target / art.height)
    art = art.resize((max(1, int(art.width * ratio)), max(1, int(art.height * ratio))), Image.LANCZOS)
    return art


def compose(size, with_text=False, radius_ratio=0.22):
    canvas = gradient(size).convert('RGBA')
    canvas.putalpha(rounded_mask(size, int(size * radius_ratio)))

    art = mascot(size, 0.60 if with_text else 0.74)

    # 柔和阴影：吉祥物下面垫一层模糊的黑影
    shadow = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    offset_y = int(size * 0.02)
    shadow_art = Image.new('RGBA', art.size, (0, 0, 0, 0))
    shadow_art.paste(art, (0, 0), art)
    shadow_art = shadow_art.filter(ImageFilter.GaussianBlur(size * 0.02))
    alpha = shadow_art.getchannel('A').point(lambda value: int(value * 0.35))
    shadow_art.putalpha(alpha)
    shadow.paste(shadow_art, ((size - art.width) // 2, (size - art.height) // 2 + offset_y), shadow_art)

    canvas = Image.alpha_composite(canvas, shadow)

    y = (size - art.height) // 2 - (int(size * 0.06) if with_text else 0)
    canvas.paste(art, ((size - art.width) // 2, y), art)

    if with_text:
        draw = ImageDraw.Draw(canvas)
        font = ImageFont.truetype(FONT, int(size * 0.13))
        text = '看山陪练'
        left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
        draw.text(((size - (right - left)) // 2 - left, int(size * 0.76)), text, font=font, fill=(255, 255, 255, 255))

    return canvas


def save(img, name):
    path = os.path.join(OUT, name)
    img.save(path, 'PNG')
    print(name, img.size, os.path.getsize(path), 'bytes')


save(compose(512), 'kanshan-oauth-512.png')
save(compose(256), 'kanshan-oauth-256.png')
save(compose(512, with_text=True), 'kanshan-oauth-text-512.png')
save(compose(256, with_text=True), 'kanshan-oauth-text-256.png')
