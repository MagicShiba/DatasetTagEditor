# Windows 截图工具 OCR 接口调查与调用可行性

> 本文档整理于 2026-11-28，起因是评估本项目（Neutralinojs 应用）能否调用 Windows 11 截图工具「扫描文本」的 OCR 能力。
> 结论是**技术上可行但不采用**，本文保留调查所得的技术细节与判断依据，供后续若真要做时直接复用，避免重复调研。

## 1. 结论速览

| 问题 | 答案 |
| --- | --- |
| 截图工具有公开的 OCR 接口/命令行吗 | **没有**。只有 `ms-screenclip:` 协议，用于唤起截图，不含 OCR |
| 它的 OCR 引擎能被外部程序调用吗 | **能**。引擎是独立的 `oneocr.dll`，硬编码 model key 即可加载 |
| 本项目要不要做 | **不做**。非公开接口、随应用升级失效、可靠性不达标，且当前没有需求 |

## 2. 截图工具本身没有任何 OCR 接口

微软唯一公开的是 `ms-screenclip:` URI 协议（[Launch Snipping Tool](https://learn.microsoft.com/zh-cn/windows/apps/develop/launch/launch-snipping-tool)），可用参数只有：

- `host`：`capture` / `discover`
- `path`：`image` / `video`
- 无值模式参数：`rectangle` / `freeform` / `window` / `RectangleRecord` 等，以及 `enabledModes` 组合
- `redirect-uri`：截图完成后回调，另外还有 `user-agent`

整个协议里**没有任何 OCR 相关参数**。而且回调需要应用具备 MSIX 包标识，未打包的 Win32 程序拿不到结果（只能走 `LaunchUriForResultsAsync`，兑换文件 token 同样需要包标识）。

另外 `snippingtool.exe /clip` 只是唤起截图，Win11 上基本已失效，不是可用入口。

## 3. 引擎文件构成

截图工具从 `11.2409.25.0` 起把离线 OCR 拆成了独立文件，位于：

```
C:\Program Files\WindowsApps\Microsoft.ScreenSketch_<版本>_x64__8wekyb3d8bbwe\SnippingTool\
```

| 文件 | 大小（实测 11.2609.15.0） | 作用 |
| --- | --- | --- |
| `oneocr.dll` | 约 40 MB | OCR 主实现，导出 20 个函数 |
| `oneocr.onemodel` | 约 58 MB | 离线模型，**加密**，加载时用 key 解密 |
| `onnxruntime.dll` | 约 15 MB | ONNX 推理后端 |

目录里同时还有 `opencv_world480.dll`、`OpencvSharpExtern.dll` 等，说明引擎内部用的是 OpenCV + ONNX 管线。

**获取路径**有两种：

```powershell
# 1) 本机已安装：查安装位置
Get-AppxPackage Microsoft.ScreenSketch | Select-Object -ExpandProperty InstallLocation
```

```text
# 2) 不依赖本机安装：从官方 Store 下载包解包
https://store.rg-adguard.net  → 输入 https://apps.microsoft.com/detail/9mz95kl8mr0l
→ 下载最新 Microsoft.ScreenSketch 的 msixbundle → 改名为 .zip 解压
→ 再解压对应架构的 SnippingToolApp.msix → 文件在 SnippingTool 目录下
```

## 4. 调用协议（逆向所得）

### 4.1 图像数据结构

输入必须是**裸像素**，不做任何文件解码：

```c
typedef struct {
    int32_t  type;       // 实测固定为 3（对应 OpenCV CV_8UC4）
    int32_t  width;      // 像素宽
    int32_t  height;     // 像素高
    int32_t  _reserved;  // 0
    int64_t  step_size;  // 每行字节数，通常 width * 4
    uint8_t* data_ptr;   // BGRA 数据指针
} Image;
```

要点：**必须是 BGRA 通道顺序**（PIL 取出的 RGBA 要交换 R/B），`type=3`。边长限制 **50 ~ 10000 px**，超出直接失败（部分社区实现是 U 会先拒掉，避免崩溃）。

### 4.2 导出函数（20 个，按调用顺序）

```c
// 初始化选项
int64_t CreateOcrInitOptions(int64_t* out_opts);
int64_t OcrInitOptionsSetUseModelDelayLoad(int64_t opts, char enable);   // 传 0 = 不延迟加载

// 创建管线（这一步才真正加载模型）
int64_t CreateOcrPipeline(char* model_path, char* key, int64_t opts, int64_t* out_pipeline);

// 处理选项
int64_t CreateOcrProcessOptions(int64_t* out_opts);
int64_t OcrProcessOptionsSetMaxRecognitionLineCount(int64_t opts, int64_t max);  // 1~1000

// 执行
int64_t RunOcrPipeline(int64_t pipeline, Image* img, int64_t opts, int64_t* out_result);

// 取结果
int64_t GetImageAngle(int64_t result, float* out_angle);          // 文本倾角（度）
int64_t GetOcrLineCount(int64_t result, int64_t* out_count);
int64_t GetOcrLine(int64_t result, int64_t index, int64_t* out_line);
int64_t GetOcrLineContent(int64_t line, char** out_text);          // UTF-8
int64_t GetOcrLineBoundingBox(int64_t line, BoundingBox** out);    // 8 个 float：x1,y1 ... x4,y4
int64_t GetOcrLineWordCount(int64_t line, int64_t* out_count);
int64_t GetOcrWord(int64_t line, int64_t index, int64_t* out_word);
int64_t GetOcrWordContent(int64_t word, char** out_text);
int64_t GetOcrWordBoundingBox(int64_t word, BoundingBox** out);
int64_t GetOcrWordConfidence(int64_t word, float* out_conf);       // 0.0 ~ 1.0

// 释放（必须全调，否则进程内泄漏）
void ReleaseOcrResult(int64_t result);
void ReleaseOcrPipeline(int64_t pipeline);
void ReleaseOcrInitOptions(int64_t opts);
void ReleaseOcrProcessOptions(int64_t opts);
```

返回值 0 表示成功，非 0 是 HRESULT 风格的错误码。

### 4.3 model key

`CreateOcrPipeline` 的第二个参数是模型解密密钥，是逆向得到的固定串——注意结尾是 **6 个连续的双引号**：

```
kj)TGtrK>f]b[Piow.gU+nC@s""""""4
```

C 字符串字面量写法：`"kj)TGtrK>f]b[Piow.gU+nC@s\"\"\"\"\"\"4"`。

## 5. 实测数据

环境：Windows 11，ScreenSketch `11.2609.15.0`，Python 3.13 + `ctypes` 直接 P/Invoke（未用任何第三方封装）。

| 阶段 | 耗时 |
| --- | --- |
| `LoadLibrary` + 绑定 20 个函数 | 7 ms |
| `CreateOcrPipeline`（含解密加载 58MB 模型） | 145 ms |
| 第 1 次 `RunOcrPipeline`（含预热） | 309 ms |
| 第 2 / 3 次 `RunOcrPipeline`（900×300，3 行） | 86 / 83 ms |

识别质量：中英混排一次识别正确，**不需要指定语言**，逐词置信度 0.995~0.996，同时返回文本倾角与 8 点多边形包围盒。此外结果里还带 `printed / handwritten` 书写体分类。

结论：单次调用约 85 ms（预热后），但**每次新建管线要付 145 ms**，所以批量场景必须常驻进程，不能一张图起一个进程。

## 6. 在 Neutralino 里怎么接（若将来要做）

Neutralino 是「单 exe + 系统 WebView」，前端只有 native API 白名单，**没有 Node、没有 FFI，不能直接 dlopen**，因此只有两条路。

### 6.1 路线 A：外部进程 + 常驻 sidecar（推荐）

一个常驻小程序加载 `oneocr.dll`，通过 stdin/stdout 交换 JSON 行。前端：

```js
// 启动一次常驻进程
let ocrId = null;
let buf = "";
const waiters = [];

async function ocrStart() {
    const exe = `${NL_PATH}/resources/data/ocr/ocr-sidecar.exe`;
    const { id } = await Neutralino.os.spawnProcess(`"${exe}"`);
    ocrId = id;

    Neutralino.events.on("spawnedProcess", (e) => {
        const { id, action, data } = e.detail;
        if (id !== ocrId) return;
        if (action === "stdOut") {
            buf += data;                       // chunk 不按行对齐，必须自己缓冲
            const lines = buf.split("\n");
            buf = lines.pop();
            for (const l of lines) if (l.trim()) waiters.shift()?.(JSON.parse(l));
        } else if (action === "exit") {
            ocrId = null;
        }
    });
}

// 图片路径走 stdin，避开命令行编码问题
function ocr(imagePath) {
    return new Promise((resolve) => {
        waiters.push(resolve);
        Neutralino.os.updateSpawnedProcess(ocrId, "stdIn",
            JSON.stringify({ path: imagePath }) + "\n");
    });
}
```

框架侧有三个已核实的事实（见 `api/os/os.cpp` 与 `lib/tinyprocess/process_win.cpp`）：

1. Windows 上 `execCommand` / `spawnProcess` 都会先包一层 `cmd.exe /c "..."`，命令字符串过 GBK 代码页 → **中文路径不要放命令行**，走 stdin。
2. `CreateProcess` 的 flags 是 `GetConsoleWindow() ? 0 : CREATE_NO_WINDOW`；`neutralino.exe` 是 GUI 子系统无控制台，因此 **不会闪黑窗**。
3. `spawnProcess` 恒定打开 stdin，`updateSpawnedProcess(id, "stdIn" | "stdInEnd" | "exit")` 可用 → 常驻进程方案成立。

一次性任务也可以用 `execCommand(cmd, { stdIn: JSON })`：把批量路径一次喂进去，再一次性拿全部输出。

**打包坑**：`resources/` 的内容会被压进 `resources.neu`（压缩包），里面的 exe **无法执行**。必须走 `copyItems` 让文件落在压缩包外——本项目已用这个机制处理 `resources/data`（产物 `dist/<name>/resources/data/` 是实体目录），照抄即可，运行时用 `NL_PATH` 定位。`nativeAllowList` 里已有 `os.*`，无需改配置。

### 6.2 路线 B：原生扩展（同进程）

写一个 C++ DLL 导出 `nativeCall(input, output, err)`，`neutralino.config.json` 里注册 `extensions` 数组并加入 `nativeAllowList`，前端调 `Neutralino.extensions.extocr.recognize({...})`。零启动开销、零 IPC，但要自己处理 base64 传图、内存释放、JSON 序列化。

编译环境是有的：`C:\Program Files\Microsoft Visual Studio\18\Insiders\VC\Tools\MSVC\14.44.35207`（及 `14.51.36231`）自带 `cl.exe`。

> 注意：PATH 里那条 `...\2022\Community\VC\Tools\MSVC\14.29.30133` 是失效残留，目录并不存在。**不要以它为依据判断"本机没装编译器"**。

### 6.3 现成的 sidecar

- `b1tg/win11-oneocr`：逆向的原始 C++ 实现，Release 有 `win11-oneocr-v0.1.0.zip`（约 79 MB，含 `ocr.exe`）。缺点是「一次一个命令行参数」，**不支持 stdin 常驻**。
- `pip install oneocr`：Python 封装，带 FastAPI 服务（`POST /` 传图片字节返回 JSON），依赖 Python 运行时不合适分发。
- `oneocr-rs`：Rust crate。本机有 `cargo 1.99`，自己编一个支持 stdin 常驻的小 exe（无第三方运行时，产物几百 KB）是成本最低的选项。

## 7. 必须知道的坑

### 坑 1：WindowsApps 目录不能直接 `LoadLibrary`

用完整路径 `LoadLibrary` 会返回 `Error 5 拒绝访问`，但 `Copy-Item` 读取是允许的。

正确做法：首次运行时把三件套复制到 `%LOCALAPPDATA%\<app>\oneocr\`，再从那里加载。顺带也避免了把微软的 Store 应用资产打进安装包（授权风险）。

### 坑 2：中文路径不能走命令行

`cmd.exe /c` 中转 + 代码页差异会把 UTF-8 路径变成乱码。用 stdin 传 JSON，或把路径 base64 编码后传参。

### 坑 3：模型 key 与文件名可能随版本变

模型文件曾经变过版本与命名，key 也是从特定版本逆向出来的。截图工具一次更新就可能全部失效，**且没有任何兼容承诺**。

## 8. 官方替代方案（将来真要 OCR 时优先考虑）

| 方案 | 可用范围 | 特点 |
| --- | --- | --- |
| `Windows.Media.Ocr`（WinRT） | Win10 1809+ / 全 Win11 | 需为每种语言单独安装 OCR 语言包；纯文字够用；带逐词包围盒 |
| `Microsoft.Windows.AI.Imaging.TextRecognizer` | 仅 Copilot+ PC（要 NPU） | Windows App SDK 1.7+，精度明显更好，带置信度与多边形，自动多语言 |
| PowerToys Text Extractor（Win+Shift+T） | 需装 PowerToys | 底层就是 `Windows.Media.Ocr`，同样**没有接口**，只能模拟热键 |

`Windows.Media.Ocr` 用 PowerShell 就能跑，注意两点：

- 必须用 **PowerShell 5.1**，`pwsh 7` 解析不了 WinRT 类型投影（会报"找不到类型"）。
- 中文逐字返回时字符之间会插空格，需要 `re.sub(r"\s+", "", text)` 清理。

调用链大致为：`StorageFile.GetFileFromPathAsync` → `OpenAsync` → `BitmapDecoder.CreateAsync` → `GetSoftwareBitmapAsync` → `OcrEngine.TryCreateFromUserProfileLanguages()` → `RecognizeAsync`（WinRT 的 `IAsyncOperation` 在 PS 里要借 `AsTask` 反射转同步）。

## 9. 为什么最后没做

1. **不可靠**：非公开接口，签名、文件名、model key 全是逆向结果，随截图工具升级失效，且失败时没有降级路径。
2. **没必要**：项目当前没有必须做 OCR 的需求；真要做也有官方 `Windows.Media.Ocr` 可用。
3. **有分发风险**：需要复制微软 Store 应用的二进制资产，打进安装包不合适。

综上，本次只做可行性调查，不写入任何代码或配置。若将来确有需求，建议先评估 `Windows.Media.Ocr` 是否够用，再考虑本文第 6.1 节的常驻 sidecar 方案。
