function desktopLaunchUrl(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const windows =
        /^http:\/\/wails\.localhost\/_magpie\/plugin\/[0-9a-fA-F]{32}\/index\.html(?:\?_o=http%3A%2F%2Fwails\.localhost)?$/;
    const macOS = /^wails:\/\/localhost\/_magpie\/plugin\/[0-9a-fA-F]{32}\/index\.html$/;
    if (windows.exec(value)?.[0] === value || macOS.exec(value)?.[0] === value) {
        return value;
    }

    return null;
}
