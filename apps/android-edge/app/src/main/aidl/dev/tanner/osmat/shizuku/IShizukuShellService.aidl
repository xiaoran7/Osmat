package dev.tanner.osmat.shizuku;

interface IShizukuShellService {
    void destroy() = 16777114;
    String exec(in String[] argv, long timeoutMs) = 1;
    byte[] screencap(int displayId) = 2;
    byte[] dumpCompactUiXmlGzip(int displayId) = 3;
    boolean setClipboardText(String text) = 4;
}
