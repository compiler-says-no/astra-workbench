' 后台启动 Astra 工作台（不显示命令行窗口），服务会自动打开默认浏览器
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = root
sh.Run "cmd /c node server.js", 0, False