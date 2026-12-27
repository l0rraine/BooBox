"""Build the pinned WeTTS installer metadata, not part of the app's runtime.
Usage: python prepare.py baker_bert_onnx.tar.gz (onnxruntime 1.32.0, onnx 1.24.0).
Pass an optional second argument to reuse a previously quantized ONNX file.
"""
import gzip
import hashlib
import json
import sys
import tarfile
import tempfile
from pathlib import Path

import onnx
from onnxruntime.quantization import QuantType, quantize_dynamic

root = Path(__file__).parent
with tarfile.open(sys.argv[1]) as archive:
    def read(name):
        return archive.extractfile("baker_bert_onnx/" + name).read()

    fp = read("final.onnx")
    offset = archive.getmember("baker_bert_onnx/final.onnx").offset_data
    lexicon = [read(x).decode().rstrip("\n").split("\n") for x in
               ["vocab.txt", "lexicon/polyphone.txt", "lexicon/pinyin_dict.txt"]]
assert hashlib.sha256(fp).hexdigest() == "0703cbca51ba2a2ee3bb49cb9db3c694a95b7690496ecaefa721121d37fee9c5"
with tempfile.TemporaryDirectory() as tmp:
    target = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(tmp) / "wetts-q8.onnx"
    if len(sys.argv) == 2:
        source = Path(tmp) / "final.onnx"
        source.write_bytes(fp)
        quantize_dynamic(source, target, weight_type=QuantType.QInt8,
                         op_types_to_quantize=["MatMul", "Gather"])
    q8 = target.read_bytes()
print("INT8 SHA-256", hashlib.sha256(q8).hexdigest())
assert hashlib.sha256(q8).hexdigest() == "4eea5555bee297935ea28ba2b31e5834d17d93e22ee7d4848ce633223d9ce541"

# Keep the graph, zero points and scales only. Locate by serialized TensorProto
# including the unique tensor name, since biases can have identical raw bytes.
def tensors(model):
    pos = 0
    for t in onnx.load_from_string(model).graph.initializer:
        encoded = t.SerializeToString()
        pos = model.index(encoded, pos)
        if t.raw_data:
            yield t, pos + encoded.index(t.raw_data)
        pos += len(encoded)

quantized = {t.name: pos for t, pos in tensors(q8)}
meta = {t.name: t for t in onnx.load_from_string(q8).graph.initializer if not t.raw_data}
plan = []
for t, src in tensors(fp):
    name = t.name
    scale, zero, width = 0, 0, 0
    size = len(t.raw_data)
    if name not in quantized:
        if name + "_scale" not in meta:
            name += "_Transposed"
            assert t.dims[0] == t.dims[1]
            width = t.dims[0]
        scale = meta[name + "_scale"].float_data[0]
        zero = meta[name + "_zero_point"].int32_data[0]
        size //= 4
        name += "_quantized"
    plan.append([offset + src, quantized.pop(name), size, scale, zero, width])
assert not quantized
graph = bytearray()
prev = 0
for _, dest, size, *_ in sorted(plan, key=lambda x: x[1]):
    graph.extend(q8[prev:dest])
    prev = dest + size
graph.extend(q8[prev:])
for name, data in [("lexicon", lexicon), ("plan", plan)]:
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    (root / (name + ".gz")).write_bytes(gzip.compress(blob, mtime=0))
(root / "graph.gz").write_bytes(gzip.compress(graph, mtime=0))
