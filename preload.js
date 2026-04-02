const { ipcRenderer } = require('electron');

window.electron = {
    send: (channel, data) => {
        let validChannels = [
            'set-token', 'start-monitoring', 'stop-monitoring', 'capture-immediate',
            'chat-window-control', 'get-chat-settings', 'save-chat-settings'
        ];
        if (validChannels.includes(channel)) {
            ipcRenderer.send(channel, data);
        }
    },
    on: (channel, func) => {
        let validChannels = ['chat-settings-updated', 'inactivity-popup'];
        if (validChannels.includes(channel)) {
            ipcRenderer.on(channel, (event, ...args) => func(...args));
        }
    }
};
