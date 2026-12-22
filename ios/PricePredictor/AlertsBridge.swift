import UIKit
import UserNotifications
import WebKit

/// Phone alerts for the website running inside the app.
///
/// The page decides what is worth an alert; this side only asks permission,
/// passes on Apple's device token, shows notifications and reports taps.
///
/// Page to app, `window.webkit.messageHandlers.alerts.postMessage({ cmd })`:
///   - `status`    report permission and token without asking for anything
///   - `enable`    ask permission, then report
///   - `notify`    show `{ id, title, body, data }` now (used when iOS wakes the
///                 app in the background and a watched card is at its price)
///   - `settings`  open this app's page in iPhone Settings
///
/// App to page:
///   - `window.__alertsEvent({ permission, token, env, error })`
///   - `window.__alertOpen(data)` when an alert is tapped
///
/// Alerts from the worker (`handleAlertScan` in worker-paste-this.js) arrive
/// through Apple's push service, so they work with the app closed. They need
/// the Push Notifications capability (`aps-environment`), which automatic
/// signing adds for a paid team.
@MainActor
final class AlertsBridge: NSObject, WKScriptMessageHandler {

    static let messageName = "alerts"
    static let shared = AlertsBridge()

    weak var webView: WKWebView?

    private var token = ""
    private var registering = false
    private var registrationError = ""   // Apple's reason for refusing a token
    private var pageLoaded = false
    private var waitingTap: String?      // JSON of a tap that came before the page did

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        switch cmd {
        case "status":
            registering = false          // asked again, so try again
            report()
        case "enable":
            registering = false
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in
                Task { @MainActor in AlertsBridge.shared.report() }
            }
        case "notify":
            notify(body)
        case "settings":
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        default:
            break
        }
    }

    // MARK: Permission and token

    private func report() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let permission: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral: permission = "granted"
            case .denied: permission = "denied"
            default: permission = "unknown"
            }
            Task { @MainActor in AlertsBridge.shared.answer(permission) }
        }
    }

    private func answer(_ permission: String) {
        // Apple can change the token, so it is asked for once every launch.
        if permission == "granted", token.isEmpty, !registering {
            registering = true
            UIApplication.shared.registerForRemoteNotifications()
        }
        #if DEBUG
        let environment = "sandbox"      // run from Xcode
        #else
        let environment = "production"   // TestFlight and the App Store
        #endif
        call("window.__alertsEvent && window.__alertsEvent",
             with: ["permission": permission, "token": token, "env": environment, "error": registrationError])
    }

    func registered(_ deviceToken: Data) {
        token = deviceToken.map { String(format: "%02x", $0) }.joined()
        registrationError = ""
        report()
    }

    func registrationFailed(_ error: Error) {
        // Always the case in some simulators, and without the push entitlement.
        print("PricePredictor: push registration failed: \(error.localizedDescription)")
        registrationError = error.localizedDescription
        report()                         // `registering` stays set, so this does not loop
    }

    // MARK: Showing one

    private func notify(_ body: [String: Any]) {
        let content = UNMutableNotificationContent()
        content.title = body["title"] as? String ?? "Price Predictor"
        content.body = body["body"] as? String ?? ""
        content.sound = .default
        content.threadIdentifier = "pickups"
        if let data = body["data"] as? [String: Any] { content.userInfo = ["open": data] }
        let id = body["id"] as? String ?? UUID().uuidString
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    // MARK: Taps

    /// The page has finished loading; hand over a tap that opened the app.
    func pageDidLoad() {
        pageLoaded = true
        if let json = waitingTap {
            waitingTap = nil
            open(json)
        }
    }

    private func open(_ json: String) {
        guard pageLoaded, let webView else {
            waitingTap = json
            return
        }
        // The page's own scripts may still be starting, so leave it a note.
        webView.evaluateJavaScript(
            "(window.__alertOpen || function (d) { window.__alertPending = d; })(\(json));",
            completionHandler: nil)
    }

    private func call(_ function: String, with payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("\(function)(\(json));", completionHandler: nil)
    }
}

extension AlertsBridge: UNUserNotificationCenterDelegate {

    /// Show alerts while the app is open too.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        if let open = info["open"] as? [String: Any],
           let data = try? JSONSerialization.data(withJSONObject: open),
           let json = String(data: data, encoding: .utf8) {
            Task { @MainActor in AlertsBridge.shared.open(json) }
        }
        completionHandler()
    }
}

/// SwiftUI has no hook for the push token, so this small delegate passes it on.
final class AppDelegate: NSObject, UIApplicationDelegate {

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // Set before launch finishes, or a tap that started the app is lost.
        UNUserNotificationCenter.current().delegate = AlertsBridge.shared
        return true
    }

    func application(_ application: UIApplication,
                     didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        AlertsBridge.shared.registered(deviceToken)
    }

    func application(_ application: UIApplication,
                     didFailToRegisterForRemoteNotificationsWithError error: Error) {
        AlertsBridge.shared.registrationFailed(error)
    }
}
