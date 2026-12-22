# 训练样例

这里的 CSV 和两段 MP4 用于验证成绩解析与录像处理。测试会按用例组合文件，请勿把它们当作一局完整同步的训练数据。

- [成绩解析测试](../tests/test_csv_parser.py)读取原始 Stats CSV。
- [对局管理测试](../webapp/tests/test_kovaak_runs.py)验证成绩导入和对局关联。
- [回放测试](../webapp/tests/test_external_telemetry_analysis_input.py)使用录像样例检查对齐与异常情况。

按[开发指南](../docs/DEVELOPMENT.md)配置环境后，在仓库根目录运行以下命令。

```sh
python -m pytest -q tests/test_csv_parser.py webapp/tests/test_kovaak_runs.py webapp/tests/test_external_telemetry_analysis_input.py
```
