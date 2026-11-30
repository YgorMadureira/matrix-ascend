@echo off
REM Compartilha o portal pela internet enquanto este PC estiver ligado (paliativo).
REM Gera a versao de producao, sobe em http://localhost:4173 e abre um tunel da Cloudflare.
cd /d "%~dp0"

echo.
echo [1/3] Gerando a versao de producao do portal...
call npm run build
if errorlevel 1 (
  echo.
  echo O build falhou. Corrija o erro acima e rode de novo.
  pause
  exit /b 1
)

echo.
echo [2/3] Subindo o portal em http://localhost:4173 - janela separada, nao feche...
start "Portal Matriz - servidor (nao feche)" cmd /k npx vite preview

echo.
echo [3/3] Abrindo o tunel. Procure abaixo a linha com
echo        https://ALGUMA-COISA.trycloudflare.com  e compartilhe esse link.
echo        Para encerrar: feche esta janela e a do servidor.
echo.
"%USERPROFILE%\cloudflared\cloudflared.exe" tunnel --no-autoupdate --url http://localhost:4173
pause
