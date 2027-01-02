"""百度 LAC 2.0.0 的 Android laclite_model 转换为 BooBox 使用的 ONNX 和 CRF。

python scripts/convert-lac.py <models_android/laclite_model> [输出目录]
依赖 numpy 和 onnx。只读取指定版本的模型，格式见 Paddle Lite naive_buffer。
"""

import hashlib
from pathlib import Path
import shutil
import sys

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

SHA256 = "df087c346e626586fc6d9a7ff2c27bf3ee373bf74577e042f72a8a4c6e541104"
DEFAULT = Path(__file__).resolve().parents[1] / "src-tauri/src/tts/g2pw/lac"


def read_weights(path):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError("请使用 v2.0.0 models_android.zip 的 laclite_model/model.nb")
    # 版本、优化器标识、图长度及图数据后面是持久化参数。
    pos = 26 + int.from_bytes(data[18:26], "little")

    def number():
        nonlocal pos
        pos += 8
        return int.from_bytes(data[pos - 8:pos], "little")

    weights = {}
    for _ in range(number()):
        length = number()
        key = data[pos:pos + length].decode()
        pos += length + 28  # 跳过版本、LoD 及数据类型字段
        shape = tuple(number() for _ in range(number()))
        size = number()
        weights[key] = np.frombuffer(data[pos:pos + size], "<f4").reshape(shape)
        pos += size
    assert pos == len(data)
    return weights


def convert(weights):
    nodes, params = [], []

    def value(name, data):
        params.append(numpy_helper.from_array(np.asarray(data), name))
        return name

    def op(kind, inputs, output, **attrs):
        nodes.append(helper.make_node(kind, inputs, [output], **attrs))
        return output

    emb = weights["word_emb"]
    n = emb.shape[1]
    x = op("Gather", [value("emb", emb), "ids"], "words")
    for layer in range(2):
        inputs, recurrent, biases = [], [], []
        for i in (layer * 2, layer * 2 + 1):
            # Paddle 将两个门和候选状态分别存储。ONNX 更新门取反，
            # 用 sigmoid(-x) = 1 - sigmoid(x) 转换输入、循环权重及偏置。
            fw = weights[f"fc_{i}.w_0"].T.copy()
            rw = weights[f"gru_{i}.w_0"].ravel()
            split = 2 * n * n
            rw = np.concatenate([rw[:split].reshape(n, 2*n).T, rw[split:].reshape(n, n).T])
            bias = (weights[f"fc_{i}.b_0"] + weights[f"gru_{i}.b_0"]).ravel()
            for tensor in (fw, rw, bias):
                tensor[:n] *= -1
            inputs.append(fw)
            recurrent.append(rw)
            biases.append(np.concatenate([bias, np.zeros_like(bias)]))
        j = str(layer)
        y = op("GRU", [x, value("W"+j, inputs), value("R"+j, recurrent), value("B"+j, biases)],
               "y"+j, direction="bidirectional", hidden_size=n)
        shape = value("shape"+j, np.array([-1, 1, n*2], np.int64))
        x = op("Reshape", [y, shape], "x"+j)
    x = op("MatMul", [x, value("W4", weights["fc_4.w_0"])], "proj")
    op("Add", [x, value("B4", weights["fc_4.b_0"])], "logits")
    graph = helper.make_graph(
        nodes, "lac",
        [helper.make_tensor_value_info("ids", TensorProto.INT64, ["len", 1])],
        [helper.make_tensor_value_info("logits", TensorProto.FLOAT, ["len", 1, 49])],
        params,
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 14)], ir_version=8)
    onnx.checker.check_model(model)
    return model


if __name__ == "__main__":
    src = Path(sys.argv[1])
    dst = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT
    weights = read_weights(src / "model.nb")
    dst.mkdir(parents=True, exist_ok=True)
    onnx.save(convert(weights), dst / "model.onnx")
    weights["crfw"].astype("<f4").tofile(dst / "crf.bin")
    for name in ("word.dic", "tag.dic", "q2b.dic"):
        shutil.copyfile(src / name, dst / name)
