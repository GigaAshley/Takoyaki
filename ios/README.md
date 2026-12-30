# Takoyaki for iOS

A native shell around the Takoyaki web app. It asks for the instance address
on first launch and loads that instance live, so web deploys reach it without
an app update.

The Xcode project is generated: `xcodegen generate` in this folder. The
`iOS app` GitHub Actions workflow builds an unsigned `.ipa` on a macOS runner;
sideload it with Sideloadly or AltStore, which sign it with your Apple ID.
