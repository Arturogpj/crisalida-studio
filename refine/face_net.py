"""Runs Google's two small face networks (face/face_find.onnx and face/face_points.onnx) with torch, which every WanGP has.

Until Morpho 1.16.0 this was onnxruntime's job. WanGP 20.20 (25 Nov 2026) stopped installing onnxruntime, so for everybody who installed WanGP
after that, Real skin stopped with "No module named 'onnxruntime'". Now nothing extra is needed. The numbers are the same (tools/skin-check/face_net_test.py).

Only the few kinds of layers these two files use are known here. An .onnx file is a protobuf: numbered fields, read by _fields()."""
from __future__ import annotations

import struct
import threading
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

KINDS = {1: np.float32, 6: np.int32, 7: np.int64, 10: np.float16}      # the number types these files use


# ---- reading the file ----

def _fields(data):
    """(number, value) of every field of one protobuf message. Values are whole numbers, 4 or 8 bytes, or a piece of the file."""
    at, end = 0, len(data)

    def whole():
        nonlocal at
        out = shift = 0
        while True:
            byte = data[at]
            at += 1
            out |= (byte & 127) << shift
            if byte < 128:
                return out
            shift += 7
    while at < end:
        tag = whole()
        kind = tag & 7
        if kind == 0:
            yield tag >> 3, whole()
        elif kind in (1, 5):
            size = 8 if kind == 1 else 4
            yield tag >> 3, data[at:at + size]
            at += size
        elif kind == 2:
            size = whole()
            yield tag >> 3, data[at:at + size]
            at += size
        else:
            raise ValueError("The face file is damaged. Install Helicon again.")


def _numbers(value):
    """whole numbers that are written one by one, or packed in one piece"""
    if isinstance(value, int):
        return [value]
    return [v - (1 << 64) if v >> 63 else v for v in _packed(value)]


def _packed(data):
    out = shift = 0
    for byte in data:
        out |= (byte & 127) << shift
        shift += 7
        if byte < 128:
            yield out
            out = shift = 0


def _tensor(data):
    shape, kind, name, raw, longs = [], 1, "", None, []
    for number, value in _fields(data):
        if number == 1:
            shape += _numbers(value)
        elif number == 2:
            kind = value
        elif number == 7:
            longs += _numbers(value)
        elif number == 8:
            name = bytes(value).decode()
        elif number == 9:
            raw = value
    numbers = np.array(longs, np.int64) if raw is None else np.frombuffer(raw, KINDS[kind])
    return name, torch.from_numpy(numbers.reshape(shape).copy())


def _attribute(data):
    name, out, many = "", None, []
    for number, value in _fields(data):
        if number == 1:
            name = bytes(value).decode()
        elif number == 2:
            out = struct.unpack("<f", value)[0]
        elif number == 3:
            out = _numbers(value)[0]
        elif number == 4:
            out = bytes(value).decode()
        elif number == 8:
            many += _numbers(value)
    return name, many if many else out


def _graph(path):
    """-> the layers in order [(kind, names in, names out, settings)], the weights, the names that go in and come out"""
    data = memoryview(Path(path).read_bytes())
    graph = next(value for number, value in _fields(data) if number == 7)
    layers, weights, goes_in, comes_out = [], {}, [], []
    named = lambda value: next(bytes(v).decode() for n, v in _fields(value) if n == 1)
    for number, value in _fields(graph):
        if number == 1:
            ins, outs, kind, settings = [], [], "", {}
            for n, v in _fields(value):
                if n == 1:
                    ins.append(bytes(v).decode())
                elif n == 2:
                    outs.append(bytes(v).decode())
                elif n == 4:
                    kind = bytes(v).decode()
                elif n == 5:
                    key, got = _attribute(v)
                    settings[key] = got
            layers.append((kind, ins, outs, settings))
        elif number == 5:
            name, weight = _tensor(value)
            weights[name] = weight
        elif number == 11:
            goes_in.append(named(value))
        elif number == 12:
            comes_out.append(named(value))
    return layers, weights, [n for n in goes_in if n not in weights], comes_out


# ---- running it ----

def _edges(x, kernel, stride):
    """SAME_UPPER: enough zeros around the picture that the result is picture / stride big; an odd one goes right and below"""
    out = []
    for size, k, s in zip(x.shape[:1:-1], kernel[::-1], stride[::-1]):
        extra = max((-(-size // s) - 1) * s + k - size, 0)
        out += [extra // 2, extra - extra // 2]
    return out


def _layer(kind, ins, settings, known):
    """One layer as a function of what comes in. known: the weights, which never change."""
    stride, kernel = tuple(settings.get("strides") or (1, 1)), tuple(settings.get("kernel_shape") or ())
    same = settings.get("auto_pad") == "SAME_UPPER"
    fixed = lambda i: known[ins[i]] if len(ins) > i and ins[i] in known else None
    if kind == "Conv":
        weight, bias, groups = fixed(1), fixed(2), settings.get("group", 1)

        def conv(x, *_):
            if same:
                e = _edges(x, kernel, stride)
                if e[0] == e[1] and e[2] == e[3]:
                    return F.conv2d(x, weight, bias, stride, (e[2], e[0]), 1, groups)
                x = F.pad(x, e)
            return F.conv2d(x, weight, bias, stride, 0, 1, groups)
        return conv
    if kind == "MaxPool":
        return lambda x: F.max_pool2d(F.pad(x, _edges(x, kernel, stride), value=float("-inf")) if same else x, kernel, stride)
    if kind == "PRelu":
        slope = fixed(1)
        slope = slope.reshape(1, -1, 1, 1) if slope.dim() != 4 else slope
        return lambda x, *_: torch.where(x < 0, x * slope, x)
    if kind == "Pad":
        pads = fixed(1).tolist()
        half = len(pads) // 2
        around = [v for i in reversed(range(half)) for v in (pads[i], pads[i + half])]
        return lambda x, *_: F.pad(x, around)
    if kind == "Reshape":
        shape = fixed(1).tolist()
        return lambda x, *_: x.reshape([x.shape[0]] + [x.shape[i] if v == 0 else v for i, v in enumerate(shape)][1:])      # the first number is how many pictures
    simple = {"Add": lambda a, b: a + b, "Relu": F.relu, "Sigmoid": torch.sigmoid, "Identity": lambda x: x,
              "Transpose": lambda x: x.permute(settings["perm"]), "Concat": lambda *x: torch.cat(x, settings["axis"]), "Flatten": lambda x: x.flatten(settings.get("axis", 1))}
    if kind not in simple:
        raise ValueError(f"The face file has a layer Morpho does not know ({kind}). Install Helicon again.")
    return simple[kind]


class Net:
    """run(pictures) -> the results in the file's own order, like onnxruntime's run(). pictures: float32 (how many, h, w, 3)."""

    def __init__(self, path):
        layers, weights, (self.goes_in,), self.comes_out = _graph(path)
        known = {name: w.float() if w.is_floating_point() else w for name, w in weights.items()}      # kept as 16-bit in the file, used as 32-bit
        self.steps, other = [], {}
        real = lambda name: other.get(name, name)
        for kind, ins, outs, settings in layers:
            ins = [real(name) for name in ins if name]
            if kind in ("Cast", "Identity"):                                   # 16-bit to 32-bit: done above
                other[outs[0]] = ins[0]
                continue
            self.steps.append((_layer(kind, ins, settings, known), ins, outs[0]))
        self.known, self.comes_out = known, [real(name) for name in self.comes_out]
        last = {name: i for i, (_, ins, _) in enumerate(self.steps) for name in ins}
        keep = set(self.comes_out) | set(known)
        self.free = [[name for name in set(ins) if last[name] == i and name not in keep] for i, (_, ins, _) in enumerate(self.steps)]

    def run(self, pictures):
        with torch.inference_mode():
            have = {**self.known, self.goes_in: torch.from_numpy(np.ascontiguousarray(pictures, np.float32))}
            for (layer, ins, out), done in zip(self.steps, self.free):
                have[out] = layer(*[have[name] for name in ins])
                for name in done:
                    del have[name]
            return [have[name].numpy() for name in self.comes_out]


_thread_lock, _inside, _before = threading.Lock(), 0, 1


class one_thread:
    """Many small pictures side by side are faster than one picture on many threads. WanGP gets its own number back afterwards."""

    def __enter__(self):
        global _inside, _before
        with _thread_lock:
            if _inside == 0:
                _before = torch.get_num_threads()
            _inside += 1
            torch.set_num_threads(1)

    def __exit__(self, *_):
        global _inside
        with _thread_lock:
            _inside -= 1
            torch.set_num_threads(_before)            # every thread has its own number, so the one that leaves always sets it back
