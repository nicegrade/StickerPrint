[Setup]
; ---- Основное ----
AppName=StickerPrint
AppVersion=6.1
AppPublisher=nicegrade
DefaultDirName=C:\StickerPrint
DefaultGroupName=StickerPrint
OutputBaseFilename=StickerPrint_Setup
Compression=lzma2
SolidCompression=yes
AlwaysRestart=no
RestartIfNeededByRun=no

; ---- Архитектура и права администратора ----
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin

; ---- Иконка установщика ----
SetupIconFile=icon.ico

[Languages]
; Русский язык интерфейса установщика
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Files]
; ---- Сервер ----
Source: "server\dist\server.exe"; DestDir: "{app}"; Flags: ignoreversion

; ---- Расширение ----
Source: "extension\*"; DestDir: "{app}\extension"; Flags: ignoreversion recursesubdirs createallsubdirs

; ---- Visual C++ Redistributable (x64) ----
Source: "VC_redist.x64.exe"; DestDir: "{tmp}"; Flags: deleteafterinstall; Check: VCRedistNeedsInstall

[Icons]
; ---- Ярлык для запуска сервера (меню Пуск) ----
Name: "{group}\StickerPrint Server"; Filename: "{app}\server.exe"; WorkingDir: "{app}"

; ---- Ярлык для удаления программы (меню Пуск) ----
Name: "{group}\Удалить StickerPrint"; Filename: "{uninstallexe}"

; ---- Ярлык на рабочем столе (опционально) ----
; Name: "{autodesktop}\StickerPrint Server"; Filename: "{app}\server.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
; ---- Автозапуск сервера при входе пользователя (нативная 64-битная ветка HKLM) ----
Root: HKLM; Subkey: "SOFTWARE\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "StickerPrintServer"; ValueData: """{app}\server.exe"""; Flags: uninsdeletevalue

[Run]
; ---- Установка Visual C++ в тихом режиме (только если не установлен) ----
Filename: "{tmp}\VC_redist.x64.exe"; Parameters: "/install /quiet /norestart"; StatusMsg: "Установка Visual C++ Redistributable..."; Flags: waituntilterminated; Check: VCRedistNeedsInstall

; ---- Запуск сервера после установки (включая тихое обновление) ----
Filename: "{app}\server.exe"; WorkingDir: "{app}"; Description: "Запустить StickerPrint Server"; Flags: nowait

[UninstallRun]
; ---- Остановка сервера перед удалением ----
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM server.exe"; Flags: runhidden waituntilterminated; RunOnceId: "StopStickerPrintServer"

[Tasks]
; ---- Опционально: ярлык на рабочем столе ----
; Name: "desktopicon"; Description: "Создать ярлык на рабочем столе"; GroupDescription: "Дополнительные задачи:"

[Code]
function VCRedistNeedsInstall(): Boolean;
var
  Installed: Cardinal;
  Minor: Cardinal;
begin
  Result := True;
  if RegQueryDWordValue(HKLM, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', Installed) then
  begin
    if Installed = 1 then
    begin
      if RegQueryDWordValue(HKLM, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Minor', Minor) then
      begin
        if Minor >= 38 then
          Result := False;
      end
      else
        Result := False;
    end;
  end;
end;

procedure StopRunningServer();
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM server.exe', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(500);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopRunningServer();
  Result := '';
end;

function NeedRestart(): Boolean;
begin
  Result := False;
end;
