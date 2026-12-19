// Morpho's NGX worker: the Neural look (NGX feature 18) and the DLSS upscale, on Direct3D 12. Ours.
//
// Written from NVIDIA's public DLSS SDK headers (github.com/NVIDIA/DLSS: include/ and lib/). It links
// NVIDIA's static NGX library; NVIDIA's own files (nvngx_dlss.dll, nvngx_dlssnr.dll) are never bundled:
// they sit in Morpho's folder (~/.crisalida/refine/ve) and are loaded from there at run time.
//
// Contract with Morpho's runner (refine/runner.py `_ngx`):
//   stdin   raw RGB24 frames at --w x --h, back to back
//   stdout  raw RGB24 frames at --out-w x --out-h
//   stderr  "frame N" progress, a final "frames=N", and errors as one plain sentence (exit code not 0)
//   --motion FILE  float32 (x, y) per input pixel per frame, in pixels: where that pixel was in the
//                  previous frame, measured from where it is now (current -> previous). First frame zeros.
//   --depth FILE   float32 per depth pixel per frame (--depth-w x --depth-h); --depth-inverted 0|1
//   --mask FILE    float32 RGBA at --mask-w x --mask-h (R intensity, G tone, B structure), one picture
//   --ve-dir DIR   Morpho's folder with NVIDIA's files
//   --probe        make the features, run one grey frame, print "probe ok" and stop (a real test)
//   --check        ask the NVIDIA driver which of the two it offers on this card, print one line each
//                  ("dlss=yes", "neural=driver" ...) and stop. No frames, no work on the card.
//   --verbose      NVIDIA's own log lines on stderr
//
// Neural look: NGX feature 18 (Neural Rendering), asked of NVIDIA's NGX core in the graphics driver through
// the public nvsdk_ngx.h D3D12 functions; the driver loads and runs NVIDIA's own file. Morpho never calls
// that file directly. Every control is read when the feature is made, so each render makes its features
// once. Passes are our loop: one feature per pass, each pass reading the previous pass's picture.
// Intensity above 1 runs the feature at 1 and pushes the difference further (out = in + k x (look - in)).
// DLSS upscale: the public SDK route (NGX core + nvngx_dlss.dll found through --ve-dir).

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#include <fcntl.h>
#include <io.h>

#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <string>
#include <vector>

#include "nvsdk_ngx.h"
#include "nvsdk_ngx_helpers.h"

#pragma comment(lib, "d3d12.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "user32.lib")

using Microsoft::WRL::ComPtr;

namespace {

bool g_verbose = false;

void Say(const char* fmt, ...) {
    char buf[1024];
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    std::fprintf(stderr, "%s\n", buf);
    std::fflush(stderr);
}

std::wstring Wide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0);
    std::wstring w((size_t)n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), (int)s.size(), &w[0], n);
    return w;
}

// ---- command line: --key value, or --flag on its own ----
struct Args {
    std::map<std::string, std::string> kv;
    bool Has(const char* k) const { return kv.count(k) != 0; }
    std::string Str(const char* k, const char* d = "") const {
        auto it = kv.find(k);
        return it == kv.end() ? std::string(d) : it->second;
    }
    int Int(const char* k, int d = 0) const {
        auto it = kv.find(k);
        return (it == kv.end() || it->second.empty()) ? d : std::atoi(it->second.c_str());
    }
    float Num(const char* k, float d = 0.f) const {
        auto it = kv.find(k);
        return (it == kv.end() || it->second.empty()) ? d : (float)std::atof(it->second.c_str());
    }
};

Args Parse(int argc, char** argv) {
    Args a;
    for (int i = 1; i < argc; ++i) {
        if (std::strncmp(argv[i], "--", 2) != 0) continue;
        std::string key = argv[i] + 2;
        if (i + 1 < argc && std::strncmp(argv[i + 1], "--", 2) != 0) a.kv[key] = argv[++i];
        else a.kv[key] = "1";
    }
    return a;
}

// ---- half floats (the RGBA16F pictures coming back from the card) ----
float HalfToFloat(uint16_t h) {
    uint32_t sign = (uint32_t)(h & 0x8000u) << 16;
    int exp = (h >> 10) & 0x1F;
    uint32_t mant = h & 0x3FFu;
    uint32_t x;
    if (exp == 0) {
        if (mant == 0) x = sign;
        else {  // subnormal
            exp = 1;
            while (!(mant & 0x400u)) { mant <<= 1; --exp; }
            mant &= 0x3FFu;
            x = sign | ((uint32_t)(exp + 112) << 23) | (mant << 13);
        }
    } else if (exp == 31) {
        x = sign | 0x7F800000u | (mant << 13);
    } else {
        x = sign | ((uint32_t)(exp + 112) << 23) | (mant << 13);
    }
    float f;
    std::memcpy(&f, &x, 4);
    return f;
}

std::vector<float> g_half;  // 65536 entries: half bits -> float

uint8_t ToByte(float v) {
    if (!(v > 0.f)) return 0;  // also catches NaN
    if (v >= 1.f) return 255;
    return (uint8_t)(v * 255.f + 0.5f);
}

// ---- Direct3D 12 ----
struct Gpu {
    ComPtr<ID3D12Device> dev;
    ComPtr<ID3D12CommandQueue> queue;
    ComPtr<ID3D12CommandAllocator> alloc;
    ComPtr<ID3D12GraphicsCommandList> list;
    ComPtr<ID3D12Fence> fence;
    HANDLE event = nullptr;
    UINT64 value = 0;
    std::string name;
    ComPtr<IDXGIAdapter1> adapter;

    bool Init() {
        ComPtr<IDXGIFactory6> factory;
        if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory)))) return false;
        for (UINT i = 0;; ++i) {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                                                    IID_PPV_ARGS(&adapter)) == DXGI_ERROR_NOT_FOUND) break;
            DXGI_ADAPTER_DESC1 desc{};
            adapter->GetDesc1(&desc);
            if ((desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) || desc.VendorId != 0x10DE) continue;
            if (SUCCEEDED(D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_12_0, IID_PPV_ARGS(&dev)))) {
                this->adapter = adapter;
                char n[256] = {};
                WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, n, sizeof(n) - 1, nullptr, nullptr);
                name = n;
                break;
            }
        }
        if (!dev) return false;
        D3D12_COMMAND_QUEUE_DESC qd{};
        qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
        if (FAILED(dev->CreateCommandQueue(&qd, IID_PPV_ARGS(&queue)))) return false;
        if (FAILED(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, IID_PPV_ARGS(&alloc)))) return false;
        if (FAILED(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, alloc.Get(), nullptr, IID_PPV_ARGS(&list)))) return false;
        list->Close();
        if (FAILED(dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&fence)))) return false;
        event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        return event != nullptr;
    }
    void Begin() {
        alloc->Reset();
        list->Reset(alloc.Get(), nullptr);
    }
    bool Submit() {
        if (FAILED(list->Close())) return false;
        ID3D12CommandList* lists[] = {list.Get()};
        queue->ExecuteCommandLists(1, lists);
        ++value;
        queue->Signal(fence.Get(), value);
        if (fence->GetCompletedValue() < value) {
            fence->SetEventOnCompletion(value, event);
            WaitForSingleObject(event, INFINITE);
        }
        return dev->GetDeviceRemovedReason() == S_OK;
    }
};

const D3D12_RESOURCE_STATES kRead =
    D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE | D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;

// One picture on the card, plus (optionally) its CPU side: an upload or a read-back buffer.
struct Tex {
    ComPtr<ID3D12Resource> res;
    D3D12_RESOURCE_STATES state = D3D12_RESOURCE_STATE_COMMON;
    UINT w = 0, h = 0;
    DXGI_FORMAT fmt = DXGI_FORMAT_UNKNOWN;
    ComPtr<ID3D12Resource> buf;
    D3D12_PLACED_SUBRESOURCE_FOOTPRINT fp{};
    UINT rows = 0;
    UINT64 rowBytes = 0, total = 0;
    uint8_t* up = nullptr;  // upload memory, mapped for the whole run
    ID3D12Resource* Get() const { return res.Get(); }
    uint8_t* Row(UINT y) const { return up + fp.Offset + (UINT64)y * fp.Footprint.RowPitch; }
};

enum Cpu { kNone = 0, kUpload = 1, kReadback = 2 };

bool MakeTex(Gpu& g, Tex& t, UINT w, UINT h, DXGI_FORMAT fmt, bool uav, Cpu cpu) {
    t.w = w;
    t.h = h;
    t.fmt = fmt;
    D3D12_HEAP_PROPERTIES hp{};
    hp.Type = D3D12_HEAP_TYPE_DEFAULT;
    D3D12_RESOURCE_DESC d{};
    d.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    d.Width = w;
    d.Height = h;
    d.DepthOrArraySize = 1;
    d.MipLevels = 1;
    d.Format = fmt;
    d.SampleDesc.Count = 1;
    d.Layout = D3D12_TEXTURE_LAYOUT_UNKNOWN;
    d.Flags = uav ? D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS : D3D12_RESOURCE_FLAG_NONE;
    t.state = D3D12_RESOURCE_STATE_COMMON;
    if (FAILED(g.dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d, t.state, nullptr, IID_PPV_ARGS(&t.res))))
        return false;
    if (cpu == kNone) return true;
    g.dev->GetCopyableFootprints(&d, 0, 1, 0, &t.fp, &t.rows, &t.rowBytes, &t.total);
    D3D12_HEAP_PROPERTIES bh{};
    bh.Type = cpu == kUpload ? D3D12_HEAP_TYPE_UPLOAD : D3D12_HEAP_TYPE_READBACK;
    D3D12_RESOURCE_DESC bd{};
    bd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    bd.Width = t.total;
    bd.Height = 1;
    bd.DepthOrArraySize = 1;
    bd.MipLevels = 1;
    bd.Format = DXGI_FORMAT_UNKNOWN;
    bd.SampleDesc.Count = 1;
    bd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    D3D12_RESOURCE_STATES bs = cpu == kUpload ? D3D12_RESOURCE_STATE_GENERIC_READ : D3D12_RESOURCE_STATE_COPY_DEST;
    if (FAILED(g.dev->CreateCommittedResource(&bh, D3D12_HEAP_FLAG_NONE, &bd, bs, nullptr, IID_PPV_ARGS(&t.buf))))
        return false;
    if (cpu == kUpload) {
        D3D12_RANGE none{0, 0};
        if (FAILED(t.buf->Map(0, &none, (void**)&t.up))) return false;
        std::memset(t.up, 0, (size_t)t.total);
    }
    return true;
}

void To(ID3D12GraphicsCommandList* l, Tex& t, D3D12_RESOURCE_STATES s) {
    if (t.state == s) return;
    D3D12_RESOURCE_BARRIER b{};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = t.res.Get();
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = t.state;
    b.Transition.StateAfter = s;
    l->ResourceBarrier(1, &b);
    t.state = s;
}

void UavDone(ID3D12GraphicsCommandList* l, Tex& t) {
    D3D12_RESOURCE_BARRIER b{};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    b.UAV.pResource = t.res.Get();
    l->ResourceBarrier(1, &b);
}

void Upload(ID3D12GraphicsCommandList* l, Tex& t) {
    To(l, t, D3D12_RESOURCE_STATE_COPY_DEST);
    D3D12_TEXTURE_COPY_LOCATION dst{};
    dst.pResource = t.res.Get();
    dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    dst.SubresourceIndex = 0;
    D3D12_TEXTURE_COPY_LOCATION src{};
    src.pResource = t.buf.Get();
    src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    src.PlacedFootprint = t.fp;
    l->CopyTextureRegion(&dst, 0, 0, 0, &src, nullptr);
    To(l, t, kRead);
}

void CopyBack(ID3D12GraphicsCommandList* l, Tex& t) {
    To(l, t, D3D12_RESOURCE_STATE_COPY_SOURCE);
    D3D12_TEXTURE_COPY_LOCATION dst{};
    dst.pResource = t.buf.Get();
    dst.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    dst.PlacedFootprint = t.fp;
    D3D12_TEXTURE_COPY_LOCATION src{};
    src.pResource = t.res.Get();
    src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    src.SubresourceIndex = 0;
    l->CopyTextureRegion(&dst, 0, 0, 0, &src, nullptr);
}

// Copies float rows (packed, `floatsPerPixel` per pixel) into an upload texture.
void FillFloats(Tex& t, const float* data, UINT floatsPerPixel) {
    const size_t rowBytes = (size_t)t.w * floatsPerPixel * 4;
    for (UINT y = 0; y < t.h; ++y) std::memcpy(t.Row(y), data + (size_t)y * t.w * floatsPerPixel, rowBytes);
}

bool ReadExact(FILE* f, void* dst, size_t bytes) { return std::fread(dst, 1, bytes, f) == bytes; }

// ---- NVIDIA NGX ----
const char* kProjectId = "3b7c2a51-9d84-4f6e-a0c2-5e18f7d43b96";  // Morpho's own project id (any GUID)

void NVSDK_CONV NgxLog(const char* message, NVSDK_NGX_Logging_Level, NVSDK_NGX_Feature) {
    if (g_verbose && message) {
        std::fprintf(stderr, "ngx: %s", message);
        std::fflush(stderr);
    }
}

// What the driver says about one feature, in one word: yes, driver (needs a newer driver), card (this card
// cannot), os, or no.
const char* Support(IDXGIAdapter* adapter, NVSDK_NGX_Feature feature, const wchar_t* data,
                    const NVSDK_NGX_FeatureCommonInfo* info) {
    NVSDK_NGX_FeatureDiscoveryInfo d{};
    d.SDKVersion = NVSDK_NGX_Version_API;
    d.FeatureID = feature;
    d.Identifier.IdentifierType = NVSDK_NGX_Application_Identifier_Type_Project_Id;
    d.Identifier.v.ProjectDesc.ProjectId = kProjectId;
    d.Identifier.v.ProjectDesc.EngineType = NVSDK_NGX_ENGINE_TYPE_CUSTOM;
    d.Identifier.v.ProjectDesc.EngineVersion = "1.0";
    d.ApplicationDataPath = data;
    d.FeatureInfo = info;
    NVSDK_NGX_FeatureRequirement req{};
    NVSDK_NGX_Result r = NVSDK_NGX_D3D12_GetFeatureRequirements(adapter, &d, &req);
    if (g_verbose) Say("feature %d: result 0x%08X, support bits %u", (int)feature, (unsigned)r, (unsigned)req.FeatureSupported);
    if (NVSDK_NGX_FAILED(r)) return (r == NVSDK_NGX_Result_FAIL_FeatureNotSupported || r == NVSDK_NGX_Result_FAIL_OutOfDate) ? "driver" : "no";
    const unsigned bits = (unsigned)req.FeatureSupported;
    if (bits == NVSDK_NGX_FeatureSupportResult_Supported) return "yes";
    if (bits & NVSDK_NGX_FeatureSupportResult_DriverVersionUnsupported) return "driver";
    if (bits & NVSDK_NGX_FeatureSupportResult_AdapterUnsupported) return "card";
    if (bits & NVSDK_NGX_FeatureSupportResult_OSVersionBelowMinimumSupported) return "os";
    return "no";
}

struct Neural {
    unsigned style = 0, preset = 0, passes = 1, automask = 0;
    float intensity = 1.f, tone = 1.f, structure = 1.f, skin = 1.f;
};

void SetSub(NVSDK_NGX_Parameter* p, const char* name, unsigned w, unsigned h) {
    char key[128];
    std::snprintf(key, sizeof(key), "%sSubrectBaseX", name); p->Set(key, 0u);
    std::snprintf(key, sizeof(key), "%sSubrectBaseY", name); p->Set(key, 0u);
    std::snprintf(key, sizeof(key), "%sSubrectWidth", name); p->Set(key, w);
    std::snprintf(key, sizeof(key), "%sSubrectHeight", name); p->Set(key, h);
}

// Everything the Neural file reads is set here, when the feature is made.
void NeuralCreateParams(NVSDK_NGX_Parameter* p, const Neural& s, unsigned w, unsigned h, bool mask) {
    p->Reset();
    p->Set(NVSDK_NGX_Parameter_Width, w);
    p->Set(NVSDK_NGX_Parameter_Height, h);
    p->Set(NVSDK_NGX_Parameter_OutWidth, w);
    p->Set(NVSDK_NGX_Parameter_OutHeight, h);
    p->Set(NVSDK_NGX_Parameter_PerfQualityValue, (int)NVSDK_NGX_PerfQuality_Value_MaxQuality);
    p->Set(NVSDK_NGX_Parameter_CreationNodeMask, 1u);
    p->Set(NVSDK_NGX_Parameter_VisibilityNodeMask, 1u);
    p->Set("DLSSNR.Enabled", 1u);
    p->Set("DLSSNR.Width", w);
    p->Set("DLSSNR.Height", h);
    p->Set("DLSSNR.Style", s.style);
    p->Set("DLSSNR.Hint.Render.Preset", s.preset);
    p->Set("DLSSNR.Intensity", std::min(1.f, std::max(0.f, s.intensity)));
    p->Set("DLSSNR.LocalToneStrength", s.tone);
    p->Set("DLSSNR.LocalStructureStrength", s.structure);
    p->Set("DLSSNR.SkinStructureStrength", s.skin);
    p->Set("DLSSNR.UseAutoMask", mask ? 0u : s.automask);  // a custom mask turns the automatic one off
    p->Set("DLSSNR.UICorrection", 0u);
}

void NeuralEvalParams(NVSDK_NGX_Parameter* p, Tex& color, Tex& out, Tex& motion, Tex& depth, Tex* mask,
                      unsigned inverted, unsigned reset) {
    p->Set("DLSSNR.Enabled", 1u);
    p->Set("DLSSNR.Color", color.Get());
    p->Set("DLSSNR.Output", out.Get());
    p->Set("DLSSNR.MVec", motion.Get());
    p->Set("DLSSNR.Depth", depth.Get());
    p->Set("DLSSNR.ControlMask", mask ? mask->Get() : (ID3D12Resource*)nullptr);  // never a stale mask
    p->Set("DLSSNR.Reset", reset);
    p->Set("DLSSNR.DepthInverted", inverted);
    p->Set("DLSSNR.MVecScaleX", 1.f);
    p->Set("DLSSNR.MVecScaleY", 1.f);
    SetSub(p, "DLSSNR.Color", color.w, color.h);
    SetSub(p, "DLSSNR.Output", out.w, out.h);
    SetSub(p, "DLSSNR.MVec", motion.w, motion.h);
    SetSub(p, "DLSSNR.Depth", depth.w, depth.h);
    if (mask) SetSub(p, "DLSSNR.ControlMask", mask->w, mask->h);
}

NVSDK_NGX_PerfQuality_Value ModeValue(const std::string& mode) {
    if (mode == "DLAA") return NVSDK_NGX_PerfQuality_Value_DLAA;
    if (mode == "Balanced") return NVSDK_NGX_PerfQuality_Value_Balanced;
    if (mode == "Performance") return NVSDK_NGX_PerfQuality_Value_MaxPerf;
    if (mode == "Ultra Performance") return NVSDK_NGX_PerfQuality_Value_UltraPerformance;
    return NVSDK_NGX_PerfQuality_Value_MaxQuality;  // Quality
}

unsigned PresetValue(const std::string& preset) {
    if (preset == "J") return NVSDK_NGX_DLSS_Hint_Render_Preset_J;
    if (preset == "K") return NVSDK_NGX_DLSS_Hint_Render_Preset_K;
    if (preset == "L") return NVSDK_NGX_DLSS_Hint_Render_Preset_L;
    if (preset == "M") return NVSDK_NGX_DLSS_Hint_Render_Preset_M;
    return NVSDK_NGX_DLSS_Hint_Render_Preset_Default;
}

}  // namespace

int main(int argc, char** argv) {
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    Args a = Parse(argc, argv);
    g_verbose = a.Has("verbose");
    const bool probe = a.Has("probe");
    if (a.Has("check")) {
        Gpu g;
        if (!g.Init()) {
            std::printf("card=none\n");
            return 0;
        }
        const std::string veDir = a.Str("ve-dir", ".");
        const std::wstring veW = Wide(veDir), dataW = veW + L"\\ngx-data";
        CreateDirectoryW(dataW.c_str(), nullptr);
        const wchar_t* paths[] = {veW.c_str()};
        NVSDK_NGX_FeatureCommonInfo info{};
        info.PathListInfo.Path = paths;
        info.PathListInfo.Length = 1;
        info.LoggingInfo.LoggingCallback = NgxLog;
        info.LoggingInfo.MinimumLoggingLevel = g_verbose ? NVSDK_NGX_LOGGING_LEVEL_VERBOSE : NVSDK_NGX_LOGGING_LEVEL_OFF;
        info.LoggingInfo.DisableOtherLoggingSinks = true;
        std::printf("card=%s\n", g.name.c_str());
        std::printf("dlss=%s\n", Support(g.adapter.Get(), NVSDK_NGX_Feature_SuperSampling, dataW.c_str(), &info));
        std::printf("neural=%s\n", Support(g.adapter.Get(), NVSDK_NGX_Feature_Reserved18, dataW.c_str(), &info));
        std::fflush(stdout);
        return 0;
    }
    const std::string job = a.Str("job");
    const int w = a.Int("w"), h = a.Int("h");
    const int ow = a.Int("out-w", w), oh = a.Int("out-h", h);
    const std::string veDir = a.Str("ve-dir");
    if ((job != "neural" && job != "dlss") || w <= 0 || h <= 0 || ow <= 0 || oh <= 0 || veDir.empty()) {
        Say("Morpho NGX worker: I need --job neural|dlss, the frame sizes and --ve-dir.");
        return 2;
    }
    if (job == "neural" && (ow != w || oh != h)) {
        Say("Morpho NGX worker: the Neural look keeps the frame size; the upscale is a separate DLSS step.");
        return 2;
    }
    const DXGI_FORMAT outFormat =
        a.Str("out-format", "rgba16f") == "rgba8" ? DXGI_FORMAT_R8G8B8A8_UNORM : DXGI_FORMAT_R16G16B16A16_FLOAT;

    g_half.resize(65536);
    for (uint32_t i = 0; i < 65536; ++i) g_half[i] = HalfToFloat((uint16_t)i);

    Gpu g;
    if (!g.Init()) {
        Say("Morpho NGX worker: no NVIDIA graphics card answered through Direct3D 12 on this PC.");
        return 3;
    }
    if (g_verbose) Say("card: %s", g.name.c_str());

    // NVIDIA's NGX core (part of the graphics driver), told to look for NVIDIA's files in Morpho's folder.
    const std::wstring veW = Wide(veDir);
    const std::wstring dataW = veW + L"\\ngx-data";
    CreateDirectoryW(dataW.c_str(), nullptr);
    const wchar_t* paths[] = {veW.c_str()};
    NVSDK_NGX_FeatureCommonInfo info{};
    info.PathListInfo.Path = paths;
    info.PathListInfo.Length = 1;
    info.LoggingInfo.LoggingCallback = NgxLog;
    info.LoggingInfo.MinimumLoggingLevel = g_verbose ? NVSDK_NGX_LOGGING_LEVEL_VERBOSE : NVSDK_NGX_LOGGING_LEVEL_OFF;
    info.LoggingInfo.DisableOtherLoggingSinks = true;
    NVSDK_NGX_Result r = NVSDK_NGX_D3D12_Init_with_ProjectID(kProjectId, NVSDK_NGX_ENGINE_TYPE_CUSTOM, "1.0",
                                                             dataW.c_str(), g.dev.Get(), &info, NVSDK_NGX_Version_API);
    if (NVSDK_NGX_FAILED(r)) {
        Say("Morpho NGX worker: NVIDIA's NGX (part of the graphics driver) did not start (code 0x%08X). "
            "Updating the NVIDIA driver usually fixes this.", (unsigned)r);
        return 4;
    }
    NVSDK_NGX_Parameter* params = nullptr;
    if (NVSDK_NGX_FAILED(NVSDK_NGX_D3D12_AllocateParameters(&params)) || !params) {
        Say("Morpho NGX worker: NVIDIA's NGX could not make its settings block.");
        NVSDK_NGX_D3D12_Shutdown1(g.dev.Get());
        return 4;
    }

    // ---- pictures on the card ----
    Tex in, out, motion, depth, mask, ping[2];
    const int depthW = a.Has("depth") ? a.Int("depth-w", w) : w;
    const int depthH = a.Has("depth") ? a.Int("depth-h", h) : h;
    bool ok = MakeTex(g, in, (UINT)w, (UINT)h, DXGI_FORMAT_R8G8B8A8_UNORM, false, kUpload) &&
              MakeTex(g, out, (UINT)ow, (UINT)oh, outFormat, true, kReadback) &&
              MakeTex(g, motion, (UINT)w, (UINT)h, DXGI_FORMAT_R32G32_FLOAT, false, kUpload) &&
              MakeTex(g, depth, (UINT)std::max(1, depthW), (UINT)std::max(1, depthH), DXGI_FORMAT_R32_FLOAT, false, kUpload);
    if (!ok) {
        Say("Morpho NGX worker: the graphics card has no room for the frame pictures (out of video memory?).");
        return 5;
    }
    FILE* motionFile = a.Has("motion") ? std::fopen(a.Str("motion").c_str(), "rb") : nullptr;
    FILE* depthFile = a.Has("depth") ? std::fopen(a.Str("depth").c_str(), "rb") : nullptr;
    const unsigned depthInverted = (unsigned)a.Int("depth-inverted", 0);
    if (!depthFile) {  // no depth: everything far away, the same for every frame
        for (UINT y = 0; y < depth.h; ++y) {
            float* row = (float*)depth.Row(y);
            for (UINT x = 0; x < depth.w; ++x) row[x] = depthInverted ? 0.f : 1.f;
        }
    }

    Neural nr;
    bool hasMask = false;
    std::vector<NVSDK_NGX_Handle*> features;
    g.Begin();
    if (job == "neural") {
        nr.style = (unsigned)std::max(0, a.Int("style", 0));
        nr.preset = (unsigned)std::max(0, a.Int("preset", 0));
        nr.passes = (unsigned)std::max(1, std::min(4, a.Int("passes", 1)));
        nr.automask = a.Int("automask", 0) ? 1u : 0u;
        nr.intensity = std::max(0.f, std::min(2.f, a.Num("intensity", 1.f)));
        nr.tone = std::max(0.f, std::min(1.f, a.Num("tone", 1.f)));
        nr.structure = std::max(0.f, std::min(1.f, a.Num("structure", 1.f)));
        nr.skin = std::max(0.f, std::min(1.f, a.Num("skin", 1.f)));

        if (a.Has("mask")) {
            const int mw = a.Int("mask-w", w), mh = a.Int("mask-h", h);
            std::vector<float> pixels((size_t)mw * mh * 4);
            FILE* mf = std::fopen(a.Str("mask").c_str(), "rb");
            const bool read = mf && std::fread(pixels.data(), 4, pixels.size(), mf) == pixels.size();
            if (mf) std::fclose(mf);
            if (!read || !MakeTex(g, mask, (UINT)mw, (UINT)mh, DXGI_FORMAT_R32G32B32A32_FLOAT, false, kUpload)) {
                Say("Morpho NGX worker: the control mask picture could not be read.");
                return 5;
            }
            FillFloats(mask, pixels.data(), 4);
            Upload(g.list.Get(), mask);
            hasMask = true;
        }
        if (nr.passes > 1) {
            if (!MakeTex(g, ping[0], (UINT)w, (UINT)h, outFormat, true, kNone) ||
                !MakeTex(g, ping[1], (UINT)w, (UINT)h, outFormat, true, kNone)) {
                Say("Morpho NGX worker: the graphics card has no room for the extra passes.");
                return 5;
            }
        }

        // The public route: NVIDIA's NGX core (the graphics driver) runs Neural Rendering itself, with the
        // file it trusts. Morpho never calls NVIDIA's Neural file directly.
        for (unsigned pass = 0; pass < nr.passes; ++pass) {
            NeuralCreateParams(params, nr, (unsigned)w, (unsigned)h, hasMask);
            NVSDK_NGX_Handle* handle = nullptr;
            r = NVSDK_NGX_D3D12_CreateFeature(g.list.Get(), NVSDK_NGX_Feature_Reserved18, params, &handle);
            if (NVSDK_NGX_FAILED(r) || !handle) {
                if (r == NVSDK_NGX_Result_FAIL_FeatureNotSupported || r == NVSDK_NGX_Result_FAIL_OutOfDate)
                    Say("Morpho NGX worker: this NVIDIA driver does not offer Neural DLSS on this card yet (code 0x%08X).", (unsigned)r);
                else
                    Say("Morpho NGX worker: the NVIDIA driver could not get Neural DLSS ready at %dx%d (code 0x%08X).", w, h, (unsigned)r);
                return 6;
            }
            features.push_back(handle);
        }
    } else {
        NVSDK_NGX_Parameter* caps = nullptr;
        int available = 0, needsDriver = 0;
        if (!NVSDK_NGX_FAILED(NVSDK_NGX_D3D12_GetCapabilityParameters(&caps)) && caps) {
            caps->Get(NVSDK_NGX_Parameter_SuperSampling_Available, &available);
            caps->Get(NVSDK_NGX_Parameter_SuperSampling_NeedsUpdatedDriver, &needsDriver);
            NVSDK_NGX_D3D12_DestroyParameters(caps);
        }
        if (!available) {
            Say(needsDriver ? "Morpho NGX worker: DLSS needs a newer NVIDIA driver on this PC."
                            : "Morpho NGX worker: DLSS is not available on this graphics card.");
            return 6;
        }
        const std::string mode = a.Str("dlss-mode", "Quality");
        const unsigned preset = PresetValue(a.Str("dlss-preset", "Default"));
        params->Set(NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_DLAA, preset);
        params->Set(NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_Quality, preset);
        params->Set(NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_Balanced, preset);
        params->Set(NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_Performance, preset);
        params->Set(NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_UltraPerformance, preset);
        params->Set(NVSDK_NGX_Parameter_DLSS_Hint_Render_Preset_UltraQuality, preset);
        NVSDK_NGX_DLSS_Create_Params cp{};
        cp.Feature.InWidth = (unsigned)w;
        cp.Feature.InHeight = (unsigned)h;
        cp.Feature.InTargetWidth = (unsigned)ow;
        cp.Feature.InTargetHeight = (unsigned)oh;
        cp.Feature.InPerfQualityValue = ModeValue(mode);
        cp.InFeatureCreateFlags = NVSDK_NGX_DLSS_Feature_Flags_MVLowRes;
        cp.InEnableOutputSubrects = false;
        NVSDK_NGX_Handle* handle = nullptr;
        r = NGX_D3D12_CREATE_DLSS_EXT(g.list.Get(), 1, 1, &handle, params, &cp);
        if (NVSDK_NGX_FAILED(r) || !handle) {
            Say("Morpho NGX worker: DLSS could not get ready for %dx%d -> %dx%d in %s mode (code 0x%08X).",
                w, h, ow, oh, mode.c_str(), (unsigned)r);
            return 6;
        }
        features.push_back(handle);
    }
    if (!g.Submit()) {
        Say("Morpho NGX worker: the graphics card stopped while getting ready.");
        return 7;
    }
    if (g_verbose) Say("ready: %s %dx%d -> %dx%d", job.c_str(), w, h, ow, oh);

    // ---- one frame at a time ----
    std::vector<uint8_t> frameIn((size_t)w * h * 3), frameOut((size_t)ow * oh * 3);
    std::vector<float> motionFrame((size_t)w * h * 2), depthFrame((size_t)depth.w * depth.h);
    const bool push = job == "neural" && nr.intensity > 1.f;  // intensity above 1: push the difference further
    long done = 0;
    int exitCode = 0;
    while (true) {
        if (probe) {
            if (done > 0) break;
            std::memset(frameIn.data(), 128, frameIn.size());
        } else if (!ReadExact(stdin, frameIn.data(), frameIn.size())) {
            break;
        }
        for (int y = 0; y < h; ++y) {
            const uint8_t* src = frameIn.data() + (size_t)y * w * 3;
            uint8_t* dst = in.Row((UINT)y);
            for (int x = 0; x < w; ++x) {
                dst[x * 4 + 0] = src[x * 3 + 0];
                dst[x * 4 + 1] = src[x * 3 + 1];
                dst[x * 4 + 2] = src[x * 3 + 2];
                dst[x * 4 + 3] = 255;
            }
        }
        if (motionFile && ReadExact(motionFile, motionFrame.data(), motionFrame.size() * 4))
            FillFloats(motion, motionFrame.data(), 2);
        if (depthFile && ReadExact(depthFile, depthFrame.data(), depthFrame.size() * 4))
            FillFloats(depth, depthFrame.data(), 1);

        g.Begin();
        ID3D12GraphicsCommandList* l = g.list.Get();
        Upload(l, in);
        Upload(l, motion);
        Upload(l, depth);
        if (hasMask) To(l, mask, kRead);
        const unsigned reset = done == 0 ? 1u : 0u;
        if (job == "neural") {
            Tex* src = &in;
            for (size_t pass = 0; pass < features.size() && exitCode == 0; ++pass) {
                Tex* dst = (pass + 1 == features.size()) ? &out : &ping[pass % 2];
                To(l, *src, kRead);
                To(l, *dst, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
                NeuralEvalParams(params, *src, *dst, motion, depth, hasMask ? &mask : nullptr, depthInverted, reset);
                r = NVSDK_NGX_D3D12_EvaluateFeature(l, features[pass], params, nullptr);
                if (NVSDK_NGX_FAILED(r)) {
                    Say("Morpho NGX worker: Neural DLSS stopped on frame %ld (code 0x%08X).", done + 1, (unsigned)r);
                    exitCode = 7;
                }
                UavDone(l, *dst);
                src = dst;
            }
        } else {
            To(l, out, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
            NVSDK_NGX_D3D12_DLSS_Eval_Params e{};
            e.Feature.pInColor = in.Get();
            e.Feature.pInOutput = out.Get();
            e.pInDepth = depth.Get();
            e.pInMotionVectors = motion.Get();
            e.InJitterOffsetX = 0.f;
            e.InJitterOffsetY = 0.f;
            e.InRenderSubrectDimensions.Width = (unsigned)w;
            e.InRenderSubrectDimensions.Height = (unsigned)h;
            e.InReset = (int)reset;
            e.InMVScaleX = 1.f;
            e.InMVScaleY = 1.f;
            r = NGX_D3D12_EVALUATE_DLSS_EXT(l, features[0], params, &e);
            if (NVSDK_NGX_FAILED(r)) {
                Say("Morpho NGX worker: DLSS stopped on frame %ld (code 0x%08X).", done + 1, (unsigned)r);
                exitCode = 7;
            }
            UavDone(l, out);
        }
        if (exitCode) {
            l->Close();
            break;
        }
        CopyBack(l, out);
        if (!g.Submit()) {
            Say("Morpho NGX worker: the graphics card stopped on frame %ld.", done + 1);
            exitCode = 7;
            break;
        }

        // Read the picture back and turn it into RGB24.
        uint8_t* mapped = nullptr;
        D3D12_RANGE range{0, (SIZE_T)out.total};
        if (FAILED(out.buf->Map(0, &range, (void**)&mapped))) {
            exitCode = 7;
            break;
        }
        for (int y = 0; y < oh; ++y) {
            const uint8_t* row = mapped + out.fp.Offset + (UINT64)y * out.fp.Footprint.RowPitch;
            uint8_t* dst = frameOut.data() + (size_t)y * ow * 3;
            const uint8_t* orig = frameIn.data() + (size_t)y * w * 3;  // same size when pushing
            for (int x = 0; x < ow; ++x) {
                for (int c = 0; c < 3; ++c) {
                    float v = outFormat == DXGI_FORMAT_R8G8B8A8_UNORM
                                  ? row[x * 4 + c] / 255.f
                                  : g_half[((const uint16_t*)row)[x * 4 + c]];
                    if (push) {
                        const float o = orig[x * 3 + c] / 255.f;
                        v = o + nr.intensity * (v - o);
                    }
                    dst[x * 3 + c] = ToByte(v);
                }
            }
        }
        D3D12_RANGE none{0, 0};
        out.buf->Unmap(0, &none);
        if (!probe) {
            if (std::fwrite(frameOut.data(), 1, frameOut.size(), stdout) != frameOut.size()) {
                exitCode = 8;  // the encoder went away (stopped)
                break;
            }
            std::fflush(stdout);
        }
        ++done;
        if (done % 12 == 0) Say("frame %ld", done);
    }

    if (probe && exitCode == 0) {
        // A grey picture should come back as a picture, not as black or noise.
        double sum = 0;
        for (uint8_t v : frameOut) sum += v;
        const double mean = frameOut.empty() ? 0 : sum / frameOut.size();
        Say("probe ok: %s on %s, mean %.1f", job.c_str(), g.name.c_str(), mean);
    } else {
        Say("frames=%ld", done);
    }

    if (motionFile) std::fclose(motionFile);
    if (depthFile) std::fclose(depthFile);
    for (auto* handle : features) NVSDK_NGX_D3D12_ReleaseFeature(handle);
    NVSDK_NGX_D3D12_DestroyParameters(params);
    NVSDK_NGX_D3D12_Shutdown1(g.dev.Get());
    return exitCode;
}
