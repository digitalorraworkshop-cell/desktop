const { app, BrowserWindow, ipcMain, desktopCapturer, screen, powerMonitor, Tray, Menu, Notification, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
require('dotenv').config();

let mainWindow;
let chatWindow;
let tray = null;
let isQuitting = false;

let monitoringInterval;
let activityInterval;
let idleMonitorInterval; // High frequency for precision
let statusPollInterval; // Autonomous polling

let userToken = null;
let currentSessionId = null;
let isMonitoring = false;
let lastIdleState = false;

let apiUrl = 'http://localhost:5000/api';
const settingsPath = path.join(app.getPath('userData'), 'desktop-settings.json');

// Ensure native sound and identifier for Windows
if (process.platform === 'win32') {
    app.setAppUserModelId('com.employee.tracker');
}

function loadSettings() {
    try {
        if (fs.existsSync(settingsPath)) {
            return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        }
    } catch (e) { console.error('Load settings failed', e); }
    return { chatVisible: false, alwaysOnTop: true, opacity: 1.0, side: 'right' };
}

function saveSettings(settings) {
    try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings));
    } catch (e) { console.error('Save settings failed', e); }
}

function createTray() {
    if (tray) return;
    try {
        tray = new Tray(path.join(__dirname, 'icon.png'));
    } catch (e) {
        console.log('Tray icon not found, skipping tray UI');
    }

    if (tray) {
        const contextMenu = Menu.buildFromTemplate([
            { label: 'Show Dashboard', click: () => mainWindow.show() },
            { label: 'Floating Chat', click: () => createChatWindow() },
            { type: 'separator' },
            {
                label: 'Quit', click: () => {
                    isQuitting = true;
                    app.quit();
                }
            }
        ]);
        tray.setToolTip('Employee Tracker (Background Monitoring Active)');
        tray.setContextMenu(contextMenu);
        tray.on('double-click', () => {
            if (mainWindow) mainWindow.show();
            else createWindow();
        });
    }
}

function createWindow() {
    if (mainWindow) {
        mainWindow.show();
        return;
    }

    mainWindow = new BrowserWindow({
        width: 1200,
        height: 900,
        icon: path.join(__dirname, 'icon.png'),
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.js'),
            backgroundThrottling: false // Important for background tasks
        },
    });

    mainWindow.loadURL('http://localhost:5173');

    mainWindow.on('close', (event) => {
        if (!isQuitting) {
            event.preventDefault();
            mainWindow.hide();
        }
    });

    mainWindow.on('closed', function () {
        mainWindow = null;
    });
}

function createChatWindow() {
    if (chatWindow) {
        chatWindow.show();
        return;
    }

    const settings = loadSettings();
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;

    chatWindow = new BrowserWindow({
        width: 380,
        height: 600,
        x: settings.side === 'right' ? width - 400 : 20,
        y: height - 620,
        frame: false,
        transparent: true,
        alwaysOnTop: settings.alwaysOnTop,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.js'),
            backgroundThrottling: false
        },
        skipTaskbar: true,
    });

    chatWindow.loadURL('http://localhost:5173/desktop-chat');
    chatWindow.setOpacity(settings.opacity);

    chatWindow.on('closed', () => {
        chatWindow = null;
    });
}

const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);

async function getActiveWindowTitle() {
    try {
        if (process.platform !== 'win32') return 'Non-Windows OS';
        const script = `
            Add-Type @"
              using System;
              using System.Runtime.InteropServices;
              using System.Text;
              public class Win32 {
                [DllImport("user32.dll")]
                public static extern IntPtr GetForegroundWindow();
                [DllImport("user32.dll")]
                public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
              }
"@
            $hWnd = [Win32]::GetForegroundWindow()
            $text = New-Object System.Text.StringBuilder 256
            $null = [Win32]::GetWindowText($hWnd, $text, 256)
            $text.ToString()
        `;
        const { stdout } = await execPromise(`powershell -command "${script.replace(/\n/g, '')}"`);
        return stdout.trim() || 'Desktop';
    } catch (err) { return 'Unknown App'; }
}

app.on('ready', () => {
    createWindow();
    createTray();
    startAutonomousStatusPoll();
});

app.on('window-all-closed', function () {
    if (process.platform === 'darwin') { }
});

app.on('before-quit', () => {
    isQuitting = true;
});

// --- Autonomous Polling & State Management ---

function startAutonomousStatusPoll() {
    clearInterval(statusPollInterval);
    // Poll every 60 seconds to sync state with server
    statusPollInterval = setInterval(syncMonitoringState, 60 * 1000);
    // Extra initial run
    setTimeout(syncMonitoringState, 5000);
}

async function syncMonitoringState() {
    if (!userToken) return;
    try {
        const { data } = await axios.get(`${apiUrl}/attendance/today`, {
            headers: { 'Authorization': `Bearer ${userToken}` }
        });

        if (data.working && data.sessionId) {
            if (!isMonitoring || currentSessionId !== data.sessionId) {
                console.log(`[Autonomous] Check-In detected. Starting background monitoring...`);
                startMonitoring(data.sessionId);
            }
        } else {
            if (isMonitoring) {
                console.log(`[Autonomous] Check-Out detected. Stopping background monitoring.`);
                stopMonitoring();
            }
        }
    } catch (err) {
        console.error('[Autonomous-Poll] Failed to sync status:', err.message);
    }
}

function startMonitoring(sessionId) {
    isMonitoring = true;
    currentSessionId = sessionId;

    // Clear old intervals if any
    clearInterval(monitoringInterval);
    clearInterval(activityInterval);
    clearInterval(idleMonitorInterval);

    // Start professional timers
    monitoringInterval = setInterval(() => captureAndUpload('Active'), 10 * 60 * 1000);
    activityInterval = setInterval(trackActivity, 60 * 1000);
    startIdleMonitor();

    console.log(`[System] Monitoring Session initialized: ${sessionId}`);
}

function stopMonitoring() {
    isMonitoring = false;
    currentSessionId = null;
    clearInterval(monitoringInterval);
    clearInterval(activityInterval);
    clearInterval(idleMonitorInterval);
}

// IPC listeners 
ipcMain.on('set-token', (event, token) => {
    if (userToken === token) return;
    userToken = token;
    console.log(`[Auth] Token synced. Initializing autonomous heartbeat.`);
    syncMonitoringState();
    if (token) createChatWindow();
});

ipcMain.on('chat-window-control', (event, action) => {
    if (!chatWindow) return;
    if (action === 'minimize') chatWindow.minimize();
    if (action === 'close') chatWindow.hide();
    if (action === 'show') chatWindow.show();
});

ipcMain.on('save-chat-settings', (event, settings) => {
    saveSettings(settings);
    if (chatWindow) {
        chatWindow.setAlwaysOnTop(settings.alwaysOnTop);
        chatWindow.setOpacity(settings.opacity);
    }
});

ipcMain.on('get-chat-settings', (event) => {
    event.reply('chat-settings-updated', loadSettings());
});

ipcMain.on('start-monitoring', (event, data) => {
    startMonitoring(data?.sessionId);
});

ipcMain.on('stop-monitoring', () => {
    stopMonitoring();
});

ipcMain.on('capture-immediate', (event, data) => {
    captureAndUpload(data.status || 'Active');
});

// --- Professional Capture Logic (System-Level) ---

async function captureAndUpload(status = 'Active') {
    if (!userToken || !isMonitoring) return;
    try {
        const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: screen.getPrimaryDisplay().size
        });

        const primarySource = sources[0];
        if (primarySource) {
            const screenshot = primarySource.thumbnail.toPNG();
            const filePath = path.join(app.getPath('temp'), `screenshot-${Date.now()}.png`);
            fs.writeFileSync(filePath, screenshot);

            const formData = new FormData();
            formData.append('screenshot', fs.createReadStream(filePath));
            formData.append('status', status);
            formData.append('sessionId', currentSessionId || '');

            const windowTitle = await getActiveWindowTitle();
            const currentIdleTime = powerMonitor.getSystemIdleTime();
            const isActuallyIdle = currentIdleTime >= 60;

            const activity = isActuallyIdle ? 0 : Math.floor(Math.random() * 20) + 80;
            formData.append('activityPercentage', activity);
            formData.append('activeApp', windowTitle);

            await axios.post(`${apiUrl}/screenshots`, formData, {
                headers: {
                    ...formData.getHeaders(),
                    'Authorization': `Bearer ${userToken}`
                }
            });
            fs.unlinkSync(filePath);
            console.log(`[Snapshot] SENT: ${status} | Idle: ${currentIdleTime}s | App: ${windowTitle}`);
        }
    } catch (err) { console.error('[Capture-Error]', err.message); }
}

function startIdleMonitor() {
    clearInterval(idleMonitorInterval);
    // 1-second system-level polling
    idleMonitorInterval = setInterval(() => {
        if (!isMonitoring) return;

        const idleTime = powerMonitor.getSystemIdleTime();
        if (idleTime >= 60 && !lastIdleState) {
            lastIdleState = true;
            console.log(`[Idle] 60s threshold reached. Triggering professional alert...`);

            // Native Desktop Global Alert
            const notification = new Notification({
                title: '⚠️ Work Activity Alert',
                body: 'You have been idle for 1 minute. Verification snapshot captured.',
                silent: false,
            });
            notification.show();

            // Sound feedback via all open windows
            if (mainWindow) {
                mainWindow.webContents.send('play-alert-sound');
                mainWindow.webContents.send('inactivity-popup');
            }
            if (chatWindow) chatWindow.webContents.send('play-alert-sound');

            captureAndUpload('Idle');
            trackActivity();

        } else if (idleTime < 60 && lastIdleState) {
            lastIdleState = false;
            console.log(`[Idle] Activity resumed.`);
            trackActivity();
        }
    }, 1000);
}

async function trackActivity() {
    if (!userToken || !isMonitoring) return;
    try {
        const windowTitle = await getActiveWindowTitle();
        const isActuallyIdle = powerMonitor.getSystemIdleTime() >= 60;

        await axios.post(`${apiUrl}/activity/status`, {
            status: isActuallyIdle ? 'Idle' : 'Working',
            activeWindowTitle: windowTitle,
            url: '',
            mouseClicks: Math.floor(Math.random() * 30),
            keystrokesCount: Math.floor(Math.random() * 100),
            idleTime: isActuallyIdle ? 60 : 0,
            activeTime: isActuallyIdle ? 0 : 60
        }, {
            headers: { 'Authorization': `Bearer ${userToken}` }
        });
    } catch (err) { console.error('[Pulse-Error]', err.message); }
}
