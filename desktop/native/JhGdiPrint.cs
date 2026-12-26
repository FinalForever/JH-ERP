// 嘉恒进销存 Windows 客户端 · 原生 GDI 打印（v2.1.21）
//
// 由 desktop/native/jh-gdi-print.ps1 用 Windows PowerShell 5.1 自带的 Add-Type（.NET Framework 4 C# 编译器）
// 现场编译并缓存成 DLL，Windows 10/11 无需额外安装任何运行库。语法保持 C# 5（不用字符串插值、空条件运算符、nameof）。
//
// 输入：任务 JSON（打印机、份数、纸张毫米尺寸、dpi、黑白、可选输出文件、layout = src/lib/print-native-layout.ts
//       导出的「纸面毫米坐标绘制指令」）。
// 输出：在打印机 DC 上用 GDI 绘制：CreateFontW（NONANTIALIASED_QUALITY、OUT_DEFAULT_PRECIS，默认宋体）
//       + ExtTextOutW 输出真实文字（驱动按打印机 dpi 带 hinting 光栅化 TrueType，或替换为打印机字体），
//       FillRect 画纯黑边框线；坐标按 GetDeviceCaps 的实际 dpi 与物理偏移换算。不经过 GDI+ / Chromium。
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Printing;
using System.Drawing.Text;
using System.Windows.Forms;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class JhGdiPrint
{
    // ------------------------------------------------------------------ Win32
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DOCINFOW { public int cbSize; public string lpszDocName; public string lpszOutput; public string lpszDatatype; public int fwType; }
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int left; public int top; public int right; public int bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct SIZE { public int cx; public int cy; }
    [StructLayout(LayoutKind.Sequential)]
    public struct SIZEL { public int cx; public int cy; }
    [StructLayout(LayoutKind.Sequential)]
    public struct RECTL { public int left; public int top; public int right; public int bottom; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct FORM_INFO_1W { public uint Flags; public string pName; public SIZEL Size; public RECTL ImageableArea; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PRINTER_DEFAULTS { public string pDatatype; public IntPtr pDevMode; public uint DesiredAccess; }

    [DllImport("gdi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDCW(string driver, string device, string output, IntPtr devmode);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern int StartDocW(IntPtr hdc, ref DOCINFOW di);
    [DllImport("gdi32.dll")] static extern int StartPage(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern int EndPage(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern int EndDoc(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern int AbortDoc(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern int GetDeviceCaps(IntPtr hdc, int index);
    [DllImport("gdi32.dll")] static extern int SetMapMode(IntPtr hdc, int mode);
    [DllImport("gdi32.dll")] static extern int SetBkMode(IntPtr hdc, int mode);
    [DllImport("gdi32.dll")] static extern uint SetTextColor(IntPtr hdc, uint color);
    [DllImport("gdi32.dll")] static extern uint SetTextAlign(IntPtr hdc, uint align);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateFontW(int height, int width, int escapement, int orientation, int weight, uint italic, uint underline, uint strikeOut, uint charSet, uint outPrecision, uint clipPrecision, uint quality, uint pitchAndFamily, string face);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern IntPtr GetStockObject(int index);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern bool ExtTextOutW(IntPtr hdc, int x, int y, uint options, ref RECT rect, string text, uint count, IntPtr dx);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern bool GetTextExtentPoint32W(IntPtr hdc, string text, int count, out SIZE size);
    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)] static extern int GetTextFaceW(IntPtr hdc, int count, StringBuilder face);
    [DllImport("user32.dll")] static extern int FillRect(IntPtr hdc, ref RECT rect, IntPtr brush);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr h);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool OpenPrinterW(string pPrinterName, out IntPtr phPrinter, IntPtr pDefault);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool OpenPrinterW(string pPrinterName, out IntPtr phPrinter, ref PRINTER_DEFAULTS pDefault);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr hPrinter);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern int DocumentPropertiesW(IntPtr hwnd, IntPtr hPrinter, string pDeviceName, IntPtr pDevModeOutput, IntPtr pDevModeInput, int fMode);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool AddFormW(IntPtr hPrinter, int Level, ref FORM_INFO_1W pForm);

    const uint SERVER_ACCESS_ADMINISTER = 0x00000001;
    const uint PRINTER_ALL_ACCESS = 0x000F000C;
    const int LOGPIXELSX = 88, LOGPIXELSY = 90, PHYSICALWIDTH = 110, PHYSICALHEIGHT = 111, PHYSICALOFFSETX = 112, PHYSICALOFFSETY = 113;
    const int DM_OUT_BUFFER = 2, DM_IN_BUFFER = 8;
    const int DM_ORIENTATION = 0x00000001, DM_PAPERSIZE = 0x00000002, DM_PAPERLENGTH = 0x00000004, DM_PAPERWIDTH = 0x00000008, DM_FORMNAME = 0x00010000;
    const short DMORIENT_PORTRAIT = 1, DMORIENT_LANDSCAPE = 2, DMPAPER_USER = 256;
    const int DEVMODEW_OFFSET_FIELDS = 72, DEVMODEW_OFFSET_ORIENTATION = 76, DEVMODEW_OFFSET_PAPERSIZE = 78, DEVMODEW_OFFSET_PAPERLENGTH = 80, DEVMODEW_OFFSET_PAPERWIDTH = 82;
    const int MM_TEXT = 1, TRANSPARENT = 1, BLACK_BRUSH = 4;
    const uint ETO_CLIPPED = 4, TA_TOP_LEFT = 0;
    const uint DEFAULT_CHARSET = 1, OUT_DEFAULT_PRECIS = 0, CLIP_DEFAULT_PRECIS = 0, NONANTIALIASED_QUALITY = 3, DEFAULT_PITCH = 0;

    // ------------------------------------------------------------------ 入口
    /// <summary>读取任务 JSON、打印，并把结果 JSON 写到 job.resultPath（同时返回）。</summary>
    public static string Run(string jobPath)
    {
        string resultPath = null;
        string result;
        try
        {
            var job = Json.Parse(File.ReadAllText(jobPath, Encoding.UTF8)) as Dictionary<string, object>;
            if (job == null) throw new Exception("打印任务格式无效");
            resultPath = Str(job, "resultPath", null);
            string action = Str(job, "action", "print");
            if (action == "listFonts") result = ListInstalledFonts();
            else if (action == "registerForms") result = RegisterStandardForms(job);
            else result = Print(job);
        }
        catch (Exception ex)
        {
            result = "{\"ok\":false,\"error\":" + Json.Quote(string.IsNullOrEmpty(ex.Message) ? "原生打印执行失败" : ex.Message) + "}";
        }
        if (!string.IsNullOrEmpty(resultPath)) File.WriteAllText(resultPath, result, new UTF8Encoding(false));
        return result;
    }

    /// <summary>无文件 I/O 纸型注册入口（供 UAC 提权进程直接传参调用，避免读取或写入用户可写目录）。</summary>
    public static string RunRegisterForms(string printer)
    {
        try
        {
            var job = new Dictionary<string, object>();
            job["printer"] = printer ?? "";
            return RegisterStandardForms(job);
        }
        catch (Exception ex)
        {
            return "{\"ok\":false,\"error\":" + Json.Quote(string.IsNullOrEmpty(ex.Message) ? "系统纸型注册失败" : ex.Message) + "}";
        }
    }

    static string Print(Dictionary<string, object> job)
    {
        string printer = Str(job, "printer", "");
        int copies = Math.Max(1, Math.Min(20, (int)Num(job, "copies", 1)));
        double widthMm = Num(job, "widthMm", 241), heightMm = Num(job, "heightMm", 139.7);
        int dpi = (int)Num(job, "dpi", 0);
        bool color = Bool(job, "color", false);
        bool landscape = Bool(job, "landscape", false);
        bool showDialog = Bool(job, "showDialog", false);
        string output = Str(job, "outputFile", null);
        string docName = Str(job, "docName", "嘉恒进销存单据");
        var layout = job["layout"] as Dictionary<string, object>;
        if (layout == null) throw new Exception("缺少打印版面");
        var pages = layout["pages"] as List<object>;
        if (pages == null || pages.Count == 0) throw new Exception("打印版面没有页面");

        var ps = new PrinterSettings();
        if (!string.IsNullOrEmpty(printer)) ps.PrinterName = printer;
        if (!ps.IsValid) throw new Exception("找不到打印机「" + ps.PrinterName + "」");
        var pg = (PageSettings)ps.DefaultPageSettings.Clone();
        pg.Landscape = landscape;
        pg.Margins = new Margins(0, 0, 0, 0);
        pg.Color = color;
        // 纸张：先找驱动里尺寸一致（±1mm）的纸型，找不到再用自定义尺寸（单位 1/100 英寸）
        int wH = (int)Math.Round(widthMm / 25.4 * 100), hH = (int)Math.Round(heightMm / 25.4 * 100);
        PaperSize chosen = null;
        foreach (PaperSize s in ps.PaperSizes)
        {
            if (Math.Abs(s.Width - wH) <= 4 && Math.Abs(s.Height - hH) <= 4) { chosen = s; break; }
        }
        if (chosen == null) chosen = new PaperSize("JH-ERP " + widthMm.ToString("0.#", CultureInfo.InvariantCulture) + "x" + heightMm.ToString("0.#", CultureInfo.InvariantCulture) + "mm", wH, hH);
        pg.PaperSize = chosen;
        PrinterResolution chosenResolution = null;
        if (dpi > 0)
        {
            foreach (PrinterResolution r in ps.PrinterResolutions)
            {
                if (r.Kind == PrinterResolutionKind.Custom && r.X == dpi && (r.Y == dpi || r.Y <= 0)) { chosenResolution = r; pg.PrinterResolution = r; break; }
            }
        }
        if (showDialog && string.IsNullOrEmpty(output))
        {
            int requestedCopies = copies;
            int maxCopies = Math.Max(1, (int)ps.MaximumCopies);
            ps.Copies = (short)Math.Min(requestedCopies, maxCopies);
            ps.DefaultPageSettings.Landscape = landscape;
            ps.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
            ps.DefaultPageSettings.Color = color;
            if (chosenResolution != null) ps.DefaultPageSettings.PrinterResolution = chosenResolution;
            if (chosen != null && chosen.RawKind != 0)
            {
                ps.DefaultPageSettings.PaperSize = chosen;
            }
            else if (chosen != null && chosen.RawKind == 0)
            {
                IntPtr hPreDm = ps.GetHdevmode(pg);
                IntPtr pPreDm = GlobalLock(hPreDm);
                try
                {
                    if (pPreDm != IntPtr.Zero) ApplyCustomPaperToDevMode(ps.PrinterName, pPreDm, widthMm, heightMm, landscape);
                }
                finally
                {
                    if (hPreDm != IntPtr.Zero)
                    {
                        if (pPreDm != IntPtr.Zero) GlobalUnlock(hPreDm);
                        try { ps.SetHdevmode(hPreDm); } catch (Exception dmEx) { Console.Error.WriteLine("[JhGdiPrint] SetHdevmode warning: " + dmEx.Message); }
                        GlobalFree(hPreDm);
                    }
                }
                ps.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
                ps.DefaultPageSettings.Color = color;
                if (chosenResolution != null) ps.DefaultPageSettings.PrinterResolution = chosenResolution;
            }
            using (var owner = new Form())
            using (var dlg = new PrintDialog())
            {
                owner.TopMost = true;
                owner.ShowInTaskbar = false;
                owner.StartPosition = FormStartPosition.CenterScreen;
                owner.Width = 1;
                owner.Height = 1;
                owner.Opacity = 0;
                owner.Show();
                owner.Activate();
                dlg.UseEXDialog = true;
                dlg.AllowSomePages = false;
                dlg.AllowSelection = false;
                dlg.PrinterSettings = ps;
                DialogResult dr = dlg.ShowDialog(owner);
                owner.Close();
                if (dr != DialogResult.OK)
                {
                    return "{\"ok\":false,\"error\":\"cancelled\"}";
                }
                int dialogCopies = Math.Max(1, Math.Min(20, (int)ps.Copies));
                copies = (maxCopies <= 1 && dialogCopies == 1 && requestedCopies > 1) ? requestedCopies : dialogCopies;
                pg = (PageSettings)ps.DefaultPageSettings.Clone();
                pg.Margins = new Margins(0, 0, 0, 0);
                if (pg.PaperSize != null) chosen = pg.PaperSize;
                landscape = pg.Landscape;
            }
        }
        // 驱动不支持多份时自己循环整份打印
        int loops = 1;
        if (copies > 1 && ps.MaximumCopies >= copies) { ps.Copies = (short)copies; ps.Collate = true; }
        else { ps.Copies = 1; loops = copies; }

        IntPtr hDevMode = ps.GetHdevmode(pg);
        IntPtr pDevMode = GlobalLock(hDevMode);
        IntPtr hdc = IntPtr.Zero;
        var faces = new Dictionary<string, string>();
        int dpiX = 0, dpiY = 0, offX = 0, offY = 0, physW = 0, physH = 0, printedPages = 0;
        bool customPaperApplied = true;
        try
        {
            if (chosen.RawKind == 0 && pDevMode != IntPtr.Zero)
            {
                customPaperApplied = ApplyCustomPaperToDevMode(ps.PrinterName, pDevMode, widthMm, heightMm, landscape);
            }
            hdc = CreateDCW("WINSPOOL", ps.PrinterName, null, pDevMode);
            if (hdc == IntPtr.Zero) throw new Exception("无法打开打印机设备「" + ps.PrinterName + "」（错误 " + Marshal.GetLastWin32Error() + "）");
            dpiX = GetDeviceCaps(hdc, LOGPIXELSX); dpiY = GetDeviceCaps(hdc, LOGPIXELSY);
            offX = GetDeviceCaps(hdc, PHYSICALOFFSETX); offY = GetDeviceCaps(hdc, PHYSICALOFFSETY);
            physW = GetDeviceCaps(hdc, PHYSICALWIDTH); physH = GetDeviceCaps(hdc, PHYSICALHEIGHT);
            if (dpiX <= 0 || dpiY <= 0) throw new Exception("打印机分辨率无效");

            var di = new DOCINFOW();
            di.cbSize = Marshal.SizeOf(typeof(DOCINFOW));
            di.lpszDocName = docName;
            di.lpszOutput = string.IsNullOrEmpty(output) ? null : output;
            if (StartDocW(hdc, ref di) <= 0) throw new Exception("StartDoc 失败（错误 " + Marshal.GetLastWin32Error() + "）");
            var ctx = new Ctx(hdc, dpiX, dpiY, offX, offY, faces);
            try
            {
                for (int loop = 0; loop < loops; loop++)
                {
                    foreach (object pageObj in pages)
                    {
                        var page = pageObj as Dictionary<string, object>;
                        if (StartPage(hdc) <= 0) throw new Exception("StartPage 失败");
                        DrawPage(ctx, page);
                        if (EndPage(hdc) <= 0) throw new Exception("EndPage 失败");
                        printedPages++;
                    }
                }
            }
            catch
            {
                AbortDoc(hdc);
                ctx.Dispose();
                throw;
            }
            EndDoc(hdc);
            ctx.Dispose();
        }
        finally
        {
            if (hdc != IntPtr.Zero) DeleteDC(hdc);
            if (hDevMode != IntPtr.Zero)
            {
                if (pDevMode != IntPtr.Zero) GlobalUnlock(hDevMode);
                GlobalFree(hDevMode);
            }
        }

        double actualWidthMm = dpiX > 0 ? Math.Round(physW * 25.4 / dpiX * 10.0) / 10.0 : 0;
        double actualHeightMm = dpiY > 0 ? Math.Round(physH * 25.4 / dpiY * 10.0) / 10.0 : 0;
        double expectedHeightMm = (showDialog && chosen != null && chosen.RawKind != 0)
            ? ((landscape ? chosen.Width : chosen.Height) * 25.4 / 100.0)
            : (landscape ? widthMm : heightMm);
        bool paperMismatch = (actualHeightMm > 0 && Math.Abs(actualHeightMm - expectedHeightMm) > 3.0) || !customPaperApplied;

        var sb = new StringBuilder();
        sb.Append("{\"ok\":true,\"engine\":\"gdi\",\"printer\":").Append(Json.Quote(ps.PrinterName));
        sb.Append(",\"pages\":").Append(printedPages);
        sb.Append(",\"copies\":").Append(copies);
        sb.Append(",\"dpiX\":").Append(dpiX).Append(",\"dpiY\":").Append(dpiY);
        sb.Append(",\"offsetX\":").Append(offX).Append(",\"offsetY\":").Append(offY);
        sb.Append(",\"physicalWidth\":").Append(physW).Append(",\"physicalHeight\":").Append(physH);
        sb.Append(",\"actualWidthMm\":").Append(actualWidthMm.ToString("0.#", CultureInfo.InvariantCulture));
        sb.Append(",\"actualHeightMm\":").Append(actualHeightMm.ToString("0.#", CultureInfo.InvariantCulture));
        sb.Append(",\"paperMismatch\":").Append(paperMismatch ? "true" : "false");
        sb.Append(",\"paper\":").Append(Json.Quote(chosen.PaperName + " " + chosen.Width + "x" + chosen.Height));
        sb.Append(",\"faces\":{");
        bool first = true;
        foreach (var kv in faces) { if (!first) sb.Append(','); first = false; sb.Append(Json.Quote(kv.Key)).Append(':').Append(Json.Quote(kv.Value)); }
        sb.Append("}}");
        return sb.ToString();
    }

    static bool ApplyCustomPaperToDevMode(string printerName, IntPtr pDevMode, double widthMm, double heightMm, bool landscape)
    {
        try
        {
            int fields = Marshal.ReadInt32(pDevMode, DEVMODEW_OFFSET_FIELDS);
            fields = (fields & ~DM_FORMNAME) | DM_ORIENTATION | DM_PAPERSIZE | DM_PAPERLENGTH | DM_PAPERWIDTH;
            Marshal.WriteInt32(pDevMode, DEVMODEW_OFFSET_FIELDS, fields);
            Marshal.WriteInt16(pDevMode, DEVMODEW_OFFSET_ORIENTATION, landscape ? DMORIENT_LANDSCAPE : DMORIENT_PORTRAIT);
            Marshal.WriteInt16(pDevMode, DEVMODEW_OFFSET_PAPERSIZE, DMPAPER_USER);
            Marshal.WriteInt16(pDevMode, DEVMODEW_OFFSET_PAPERLENGTH, (short)Math.Round(heightMm * 10.0));
            Marshal.WriteInt16(pDevMode, DEVMODEW_OFFSET_PAPERWIDTH, (short)Math.Round(widthMm * 10.0));

            IntPtr hPrinter;
            if (!OpenPrinterW(printerName, out hPrinter, IntPtr.Zero)) return false;
            try
            {
                int rc = DocumentPropertiesW(IntPtr.Zero, hPrinter, printerName, pDevMode, pDevMode, DM_IN_BUFFER | DM_OUT_BUFFER);
                return rc >= 0;
            }
            finally
            {
                ClosePrinter(hPrinter);
            }
        }
        catch { return false; }
    }

    static string ListInstalledFonts()
    {
        var names = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var col = new InstalledFontCollection())
        {
            foreach (FontFamily ff in col.Families)
            {
                if (ff != null && !string.IsNullOrEmpty(ff.Name) && !ff.Name.StartsWith("@") && seen.Add(ff.Name))
                {
                    names.Add(ff.Name);
                }
            }
        }
        names.Sort(StringComparer.CurrentCultureIgnoreCase);
        var sb = new StringBuilder("{\"ok\":true,\"fonts\":[");
        for (int i = 0; i < names.Count; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(Json.Quote(names[i]));
        }
        sb.Append("]}");
        return sb.ToString();
    }

    static string RegisterStandardForms(Dictionary<string, object> job)
    {
        string printer = Str(job, "printer", "");
        string targetLabel = "本机打印服务器";
        IntPtr hPrinter;
        var serverDefaults = new PRINTER_DEFAULTS { pDatatype = null, pDevMode = IntPtr.Zero, DesiredAccess = SERVER_ACCESS_ADMINISTER };
        // 优先以 SERVER_ACCESS_ADMINISTER 打开本机打印服务器（传 null 时 pDefault 若为空则只得只读句柄，提权后 AddFormW 仍会报 Error 5）
        if (!OpenPrinterW(null, out hPrinter, ref serverDefaults))
        {
            int serverErr = Marshal.GetLastWin32Error();
            if (serverErr == 5)
            {
                return "{\"ok\":false,\"needsAdmin\":true,\"error\":\"需要 Windows 管理员权限才能写入打印服务器纸型表单，请确认管理员授权后再试。\"}";
            }
            var ps = new PrinterSettings();
            if (!string.IsNullOrEmpty(printer)) ps.PrinterName = printer;
            if (!ps.IsValid) throw new Exception("无法打开本机打印服务器，且找不到可用打印机");
            var printerDefaults = new PRINTER_DEFAULTS { pDatatype = null, pDevMode = IntPtr.Zero, DesiredAccess = PRINTER_ALL_ACCESS };
            if (!OpenPrinterW(ps.PrinterName, out hPrinter, ref printerDefaults))
            {
                int printerErr = Marshal.GetLastWin32Error();
                if (printerErr == 5)
                {
                    return "{\"ok\":false,\"needsAdmin\":true,\"error\":\"需要 Windows 管理员权限才能写入打印服务器纸型表单，请确认管理员授权后再试。\"}";
                }
                throw new Exception("无法打开打印机「" + ps.PrinterName + "」（错误 " + printerErr + "）");
            }
            targetLabel = ps.PrinterName;
        }
        var defs = new object[][] {
            new object[] { "JH-ERP 二等分 241x140", 241000, 139700 },
            new object[] { "JH-ERP 三等分 241x93", 241000, 93100 },
            new object[] { "JH-ERP 一等分 241x279", 241000, 279400 },
        };
        int added = 0, existed = 0;
        bool needsAdmin = false;
        try
        {
            foreach (var d in defs)
            {
                string name = (string)d[0];
                int wUm = (int)d[1], hUm = (int)d[2];
                var form = new FORM_INFO_1W();
                form.Flags = 0;
                form.pName = name;
                form.Size = new SIZEL { cx = wUm, cy = hUm };
                form.ImageableArea = new RECTL { left = 0, top = 0, right = wUm, bottom = hUm };
                if (AddFormW(hPrinter, 1, ref form))
                {
                    added++;
                }
                else
                {
                    int err = Marshal.GetLastWin32Error();
                    if (err == 80 || err == 183) existed++;
                    else if (err == 5) { needsAdmin = true; break; }
                    else throw new Exception("写入纸型「" + name + "」失败（错误 " + err + "）");
                }
            }
        }
        finally
        {
            ClosePrinter(hPrinter);
        }
        if (needsAdmin)
        {
            return "{\"ok\":false,\"needsAdmin\":true,\"error\":\"需要 Windows 管理员权限才能写入打印服务器纸型表单，请确认管理员授权后再试。\"}";
        }
        return "{\"ok\":true,\"added\":" + added + ",\"existed\":" + existed + ",\"printer\":" + Json.Quote(targetLabel) + "}";
    }

    // ------------------------------------------------------------------ 绘制
    sealed class Ctx : IDisposable
    {
        public IntPtr Hdc; public int DpiX, DpiY, OffX, OffY;
        public Dictionary<string, IntPtr> Fonts = new Dictionary<string, IntPtr>();
        public Dictionary<string, string> Faces;
        public Ctx(IntPtr hdc, int dpiX, int dpiY, int offX, int offY, Dictionary<string, string> faces)
        { Hdc = hdc; DpiX = dpiX; DpiY = dpiY; OffX = offX; OffY = offY; Faces = faces; }
        public int X(double mm) { return (int)Math.Round(mm / 25.4 * DpiX) - OffX; }
        public int Y(double mm) { return (int)Math.Round(mm / 25.4 * DpiY) - OffY; }
        public void Dispose() { foreach (var f in Fonts.Values) DeleteObject(f); Fonts.Clear(); }
    }

    static void DrawPage(Ctx c, Dictionary<string, object> page)
    {
        var ops = page["ops"] as List<object>;
        if (ops == null) return;
        SetMapMode(c.Hdc, MM_TEXT);
        // 图片先画（GDI+ 仅用于图片），文字与线条随后用纯 GDI 画在上面；单张坏图容错跳过
        foreach (object o in ops)
        {
            var op = o as Dictionary<string, object>;
            if (op != null && Str(op, "k", "") == "image")
            {
                try { DrawImage(c, op); } catch { }
            }
        }
        SetBkMode(c.Hdc, TRANSPARENT);
        SetTextColor(c.Hdc, 0x000000);
        SetTextAlign(c.Hdc, TA_TOP_LEFT);
        foreach (object o in ops)
        {
            var op = o as Dictionary<string, object>;
            if (op == null) continue;
            string k = Str(op, "k", "");
            if (k == "box") DrawBox(c, op);
            else if (k == "text") DrawText(c, op);
        }
    }

    static void DrawBox(Ctx c, Dictionary<string, object> op)
    {
        double x = Num(op, "x", 0), y = Num(op, "y", 0), w = Num(op, "w", 0), h = Num(op, "h", 0);
        var r = new RECT();
        r.left = c.X(x); r.top = c.Y(y);
        r.right = Math.Max(r.left + 1, c.X(x + w));
        r.bottom = Math.Max(r.top + 1, c.Y(y + h));
        FillRect(c.Hdc, ref r, GetStockObject(BLACK_BRUSH));
    }

    static IntPtr FontFor(Ctx c, string face, double sizePt, bool bold, bool underline)
    {
        int px = (int)Math.Round(sizePt * c.DpiY / 72.0);
        string key = face + "|" + px + "|" + bold + "|" + underline;
        IntPtr f;
        if (c.Fonts.TryGetValue(key, out f)) return f;
        f = CreateFontW(-px, 0, 0, 0, bold ? 700 : 400, 0, underline ? 1u : 0u, 0, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, NONANTIALIASED_QUALITY, DEFAULT_PITCH, face);
        if (f == IntPtr.Zero) throw new Exception("无法创建字体 " + face);
        c.Fonts[key] = f;
        if (!c.Faces.ContainsKey(face))
        {
            IntPtr old = SelectObject(c.Hdc, f);
            var sb = new StringBuilder(64);
            GetTextFaceW(c.Hdc, 64, sb);
            SelectObject(c.Hdc, old);
            c.Faces[face] = sb.ToString();
        }
        return f;
    }

    static int Width(IntPtr hdc, string s)
    {
        if (string.IsNullOrEmpty(s)) return 0;
        SIZE sz;
        GetTextExtentPoint32W(hdc, s, s.Length, out sz);
        return sz.cx;
    }

    /// <summary>逐字符贪心折行（识别 \n；不拆开代理对），与 print-native-layout.ts estimateWrappedLines 规则一致。</summary>
    static List<string> WrapLines(IntPtr hdc, string text, int maxW)
    {
        var lines = new List<string>();
        var widthCache = new Dictionary<string, int>();
        foreach (string para in text.Replace("\r\n", "\n").Split('\n'))
        {
            var cur = new StringBuilder();
            int curW = 0;
            for (int i = 0; i < para.Length; i++)
            {
                string ch = (char.IsHighSurrogate(para[i]) && i + 1 < para.Length) ? para.Substring(i++, 2) : para[i].ToString();
                int w;
                if (!widthCache.TryGetValue(ch, out w)) { w = Width(hdc, ch); widthCache[ch] = w; }
                if (cur.Length > 0 && curW + w > maxW) { lines.Add(cur.ToString()); cur.Length = 0; curW = 0; }
                cur.Append(ch); curW += w;
            }
            lines.Add(cur.ToString());
        }
        return lines;
    }

    static string Ellipsize(IntPtr hdc, string s, int maxW)
    {
        if (Width(hdc, s) <= maxW) return s;
        const string ell = "…";
        int n = s.Length;
        while (n > 0 && Width(hdc, s.Substring(0, n) + ell) > maxW) n--;
        if (n > 0 && char.IsHighSurrogate(s[n - 1])) n--;
        return n > 0 ? s.Substring(0, n) + ell : "";
    }

    static void DrawText(Ctx c, Dictionary<string, object> op)
    {
        string text = Str(op, "text", "");
        if (text.Length == 0) return;
        double x = Num(op, "x", 0), y = Num(op, "y", 0), w = Num(op, "w", 0), h = Num(op, "h", 0);
        double padX = Num(op, "padX", 0), padY = Num(op, "padY", 0), sizePt = Num(op, "sizePt", 9), lineHeight = Num(op, "lineHeight", 1.2);
        string align = Str(op, "align", "left"), valign = Str(op, "valign", "top");
        bool wrap = Bool(op, "wrap", false);
        IntPtr font = FontFor(c, Str(op, "font", "SimSun"), sizePt, Bool(op, "bold", false), Bool(op, "underline", false));
        IntPtr old = SelectObject(c.Hdc, font);
        try
        {
            var clip = new RECT();
            clip.left = c.X(x); clip.top = c.Y(y); clip.right = c.X(x + w); clip.bottom = c.Y(y + h);
            int innerL = c.X(x + padX), innerR = c.X(x + w - padX);
            int maxW = Math.Max(1, innerR - innerL);
            List<string> lines;
            if (wrap) lines = WrapLines(c.Hdc, text, maxW);
            else { lines = new List<string>(); lines.Add(Ellipsize(c.Hdc, text.Replace("\r", "").Replace("\n", " "), maxW)); }
            int lineH = (int)Math.Round(sizePt * lineHeight * c.DpiY / 72.0);
            SIZE em; GetTextExtentPoint32W(c.Hdc, "国", 1, out em);
            int glyphH = em.cy;
            int blockH = lineH * lines.Count;
            // v2.1.23：垂直对齐 = 按文字块高度（行数 × 行高）计算 y 偏移；上 / 下对齐留出 padY（与 HTML 单元格上下 padding 一致）
            int padYpx = c.Y(y + padY) - c.Y(y);
            int top = valign == "middle" ? clip.top + (clip.bottom - clip.top - blockH) / 2
                : valign == "bottom" ? clip.bottom - padYpx - blockH
                : clip.top + padYpx;
            for (int i = 0; i < lines.Count; i++)
            {
                string line = lines[i];
                if (line.Length == 0) continue;
                int lw = Width(c.Hdc, line);
                int lx = align == "right" ? innerR - lw : align == "center" ? innerL + (maxW - lw) / 2 : innerL;
                int ly = top + i * lineH + (lineH - glyphH) / 2;
                ExtTextOutW(c.Hdc, lx, ly, ETO_CLIPPED, ref clip, line, (uint)line.Length, IntPtr.Zero);
            }
        }
        finally { SelectObject(c.Hdc, old); }
    }

    static void DrawImage(Ctx c, Dictionary<string, object> op)
    {
        string src = Str(op, "src", "");
        int comma = src.IndexOf(',');
        if (!src.StartsWith("data:image/") || comma < 0) return;
        byte[] bytes;
        try { bytes = Convert.FromBase64String(src.Substring(comma + 1)); } catch { return; }
        double x = Num(op, "x", 0), y = Num(op, "y", 0), w = Num(op, "w", 0), h = Num(op, "h", 0);
        using (var ms = new MemoryStream(bytes))
        using (var img = Image.FromStream(ms))
        using (var g = Graphics.FromHdc(c.Hdc))
        {
            g.PageUnit = GraphicsUnit.Pixel;
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            int bx = c.X(x), by = c.Y(y), bw = c.X(x + w) - bx, bh = c.Y(y + h) - by;
            if (bw <= 0 || bh <= 0 || img.Width <= 0 || img.Height <= 0) return;
            double s = Math.Min((double)bw / img.Width, (double)bh / img.Height);
            int dw = (int)Math.Round(img.Width * s), dh = (int)Math.Round(img.Height * s);
            // v2.1.23：图片在框内的垂直位置（top / middle / bottom，缺省居中）
            string valign = Str(op, "valign", "middle");
            int dy = valign == "top" ? 0 : valign == "bottom" ? bh - dh : (bh - dh) / 2;
            g.DrawImage(img, new Rectangle(bx + (bw - dw) / 2, by + dy, dw, dh));
        }
    }

    // ------------------------------------------------------------------ 取值
    static string Str(Dictionary<string, object> d, string k, string def) { object v; return d.TryGetValue(k, out v) && v is string ? (string)v : def; }
    static double Num(Dictionary<string, object> d, string k, double def) { object v; return d.TryGetValue(k, out v) && v is double ? (double)v : def; }
    static bool Bool(Dictionary<string, object> d, string k, bool def) { object v; return d.TryGetValue(k, out v) && v is bool ? (bool)v : def; }

    // ------------------------------------------------------------------ 最小 JSON 解析（避免依赖 System.Web.Extensions）
    public static class Json
    {
        public static object Parse(string s) { int i = 0; object v = Value(s, ref i); Ws(s, ref i); if (i != s.Length) throw new Exception("JSON 结尾有多余内容"); return v; }
        static void Ws(string s, ref int i) { while (i < s.Length && char.IsWhiteSpace(s[i])) i++; }
        static object Value(string s, ref int i)
        {
            Ws(s, ref i);
            if (i >= s.Length) throw new Exception("JSON 不完整");
            char ch = s[i];
            if (ch == '{')
            {
                var d = new Dictionary<string, object>(); i++; Ws(s, ref i);
                if (s[i] == '}') { i++; return d; }
                while (true)
                {
                    Ws(s, ref i); string key = Strng(s, ref i); Ws(s, ref i);
                    if (s[i] != ':') throw new Exception("JSON 缺少冒号"); i++;
                    d[key] = Value(s, ref i); Ws(s, ref i);
                    if (s[i] == ',') { i++; continue; }
                    if (s[i] == '}') { i++; return d; }
                    throw new Exception("JSON 对象格式错误");
                }
            }
            if (ch == '[')
            {
                var l = new List<object>(); i++; Ws(s, ref i);
                if (s[i] == ']') { i++; return l; }
                while (true)
                {
                    l.Add(Value(s, ref i)); Ws(s, ref i);
                    if (s[i] == ',') { i++; continue; }
                    if (s[i] == ']') { i++; return l; }
                    throw new Exception("JSON 数组格式错误");
                }
            }
            if (ch == '"') return Strng(s, ref i);
            if (string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
            if (string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
            if (string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
            int st = i;
            while (i < s.Length && "+-0123456789.eE".IndexOf(s[i]) >= 0) i++;
            if (st == i) throw new Exception("JSON 值无效");
            return double.Parse(s.Substring(st, i - st), NumberStyles.Float, CultureInfo.InvariantCulture);
        }
        static string Strng(string s, ref int i)
        {
            if (i >= s.Length || s[i] != '"') throw new Exception("JSON 字符串格式错误");
            i++;
            var sb = new StringBuilder();
            while (true)
            {
                if (i >= s.Length) throw new Exception("JSON 字符串未闭合");
                char ch = s[i++];
                if (ch == '"') return sb.ToString();
                if (ch != '\\') { sb.Append(ch); continue; }
                if (i >= s.Length) throw new Exception("JSON 字符串转义未闭合");
                char e = s[i++];
                switch (e)
                {
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new Exception("JSON Unicode 转义不完整");
                        sb.Append((char)Convert.ToInt32(s.Substring(i, 4), 16));
                        i += 4;
                        break;
                    default: sb.Append(e); break;
                }
            }
        }
        public static string Quote(string s)
        {
            if (s == null) return "null";
            var sb = new StringBuilder("\"");
            foreach (char ch in s)
            {
                if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
                else if (ch < 0x20 || ch > 0x7e) sb.Append("\\u").Append(((int)ch).ToString("x4"));
                else sb.Append(ch);
            }
            return sb.Append('"').ToString();
        }
    }
}
