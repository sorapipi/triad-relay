Option Explicit
Dim shell, files, mode, result
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
shell.CurrentDirectory = files.GetParentFolderName(WScript.ScriptFullName)

mode = "--silent"
If WScript.Arguments.Count = 1 Then
  If WScript.Arguments(0) = "--startup" Then mode = "--startup"
End If

' Use a relative command so spaces and shell characters in the project path stay literal.
result = shell.Run("""%ComSpec%"" /d /c start-windows.bat " & mode, 0, True)
If result <> 0 And mode <> "--startup" Then
  MsgBox "Could not start Triad Relay. Check Node.js and config.json (use a fixed port), then run scripts\start-windows.bat for details.", vbExclamation, "Triad Relay"
End If
WScript.Quit result
