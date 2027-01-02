# 内置多音字列表对账（g2pW INT8 + pypinyin 词典）

对账口径：每条字面规则单独作为输入送给 g2pW INT8（无上下文，对模型偏严），
参考读音为 pypinyin 0.55 整词读音（大陆标准）。

## 统计（1593 条字面规则）

| 类别 | 条数 | 处理 |
|---|---|---|
| 与 g2pW 一致，且词条在 pypinyin 词典中 | 1074 | 删除（词典覆盖） |
| 与 g2pW 一致，但词条不在 pypinyin 词典中 | 271 | 保留（无模型兜底） |
| 列表纠正 g2pW（大陆标准/模型错误） | 107 | 保留 |
| 改动字不在 g2pW 多音字表内（系/巷/尽…） | 59 | 保留 |
| 其他（地名/姓氏） | 4 | 保留 |
| **列表错误（g2pW 正确）** | **78** | **删除** |
| 正则/语流规则 | 5 | 保留 |

精简后内置列表：**446 条**（原 1598 条）。

## 删除的 78 条错误规则

| 词条 | 原替换 | 正确读音（大陆） |
|---|---|---|
| 重男轻女 | 崇男轻女 | zhong4 nan2 qing1 nv3 |
| 长相 | 常相 | zhang3 xiang4 |
| 值得 | 值德 | zhi2 de5 |
| 懂得 | 懂德 | dong3 de5 |
| 睡得 | 睡的 | shui4 de2 |
| 用得 | 用的 | yong4 de2 |
| 因为 | 因围 | yin1 wei4 |
| 为民 | 围民 | wei4 min2 |
| 为国 | 围国 | wei4 guo2 |
| 为公 | 围公 | wei4 gong1 |
| 为我 | 围我 | wei4 wo3 |
| 为你 | 围你 | wei4 ni3 |
| 为他 | 围他 | wei4 ta1 |
| 为她 | 围她 | wei4 ta1 |
| 为大家 | 围大家 | wei4 da4 jia1 |
| 为虎作伥 | 围虎作伥 | wei4 hu3 zuo4 chang1 |
| 难处 | 难触 | nan2 chu3 |
| 存折 | 存舌 | cun2 zhe2 |
| 亏折 | 亏舌 | kui1 zhe2 |
| 空白 | 崆白 | kong4 bai2 |
| 补空 | 补控 | bu3 kong1 |
| 口角 | 口绝 | kou3 jiao3 |
| 角抵 | 绝抵 | jiao3 di3 |
| 好觉 | 好叫 | hao3 jue2 |
| 朝会 | 潮会 | zhao1 hui4 |
| 调档 | 掉档 | tiao2 dang4 |
| 强嫁 | 抢嫁 | qiang2 jia4 |
| 强买强卖 | 抢买抢卖 | qiang2 mai3 qiang2 mai4 |
| 强撑 | 抢撑 | qiang2 cheng1 |
| 强打精神 | 抢打精神 | qiang2 da3 jing1 shen2 |
| 历数 | 历鼠 | li4 shu4 |
| 数不胜数 | 鼠不胜树 | shu3 bu4 sheng4 shu3 |
| 花着 | 花招 | hua1 zhe5 |
| 何曾 | 何层 | he2 zeng1 |
| 教徒弟 | 交徒弟 | jiao4 tu2 di4 |
| 教弟子 | 交弟子 | jiao4 di4 zi3 |
| 教武功 | 交武功 | jiao4 wu3 gong1 |
| 好酒 | 浩酒 | hao3 jiu3 |
| 矿藏 | 矿葬 | kuang4 cang2 |
| 藏经阁 | 葬经阁 | cang2 jing1 ge2 |
| 库藏 | 库葬 | ku4 cang2 |
| 一天 | 意天 | yi1 tian1 |
| 一年 | 意年 | yi1 nian2 |
| 一生 | 意生 | yi1 sheng1 |
| 一同 | 意同 | yi1 tong2 |
| 一边 | 意边 | yi1 bian1 |
| 一时 | 意时 | yi1 shi2 |
| 一举 | 意举 | yi1 ju3 |
| 一觉 | 宜叫 | yi1 jiao4 |
| 一样 | 宜样 | yi1 yang4 |
| 一切 | 宜切 | yi1 qie4 |
| 一共 | 宜共 | yi1 gong4 |
| 一块 | 宜块 | yi1 kuai4 |
| 一下 | 宜下 | yi1 xia4 |
| 流血 | 流谑 | liu2 xie3 |
| 剥开 | 包开 | bo1 kai1 |
| 剥橘子 | 包橘子 | bo1 ju2 zi5 |
| 剥蒜 | 包蒜 | bo1 suan4 |
| 塞住 | 筛住 | sai1 zhu4 |
| 塞子 | 筛子 | sai1 zi5 |
| 塞满 | 筛满 | sai1 man3 |
| 塞进 | 筛进 | sai1 jin4 |
| 塞车 | 筛车 | sai1 che1 |
| 丢三落四 | 丢三拉四 | diu1 san1 la4 si4 |
| 落东西 | 拉东西 | luo4 dong1 xi1 |
| 和稀泥 | 活稀泥 | huo4 xi1 ni2 |
| 和牌 | 胡牌 | he2 pai2 |
| 华阴 | 化阴 | hua2 yin1 |
| 华县 | 化县 | hua2 xian4 |
| 六合 | 陆合 | liu4 he2 |
| 天台 | 天胎 | tian1 tai2 |
| 澹台 | 淡台 | tan2 tai2 |
| 姓单 | 姓善 | xing4 dan1 |
| 姓区 | 姓欧 | xing4 qu1 |
| 姓查 | 姓扎 | xing4 cha2 |
| 姓盖 | 姓葛 | xing4 gai4 |
| 姓覃 | 姓琴 | xing4 tan2 |
| 姓华 | 姓化 | xing4 hua2 |
