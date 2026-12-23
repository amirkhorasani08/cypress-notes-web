# Cypress Notes — downloads branch

Prebuilt files only (Android APK, Windows installer and portable zip, web app zip), one folder per version.
Pushing this branch runs `.github/workflows/release.yml`, which publishes each folder as a GitHub Release.
The web app itself is served from the `main` branch.
