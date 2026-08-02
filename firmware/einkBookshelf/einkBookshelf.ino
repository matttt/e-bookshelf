#include <Arduino.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Wire.h>
#include <driver/rtc_io.h>
#include <esp_sleep.h>

#include "../ESP32-S3/DEV_Config.h"
#include "../ESP32-S3/EPD_10in85g.h"

// Put local overrides in firmware/secrets.h, or provide these as build defines.
// Example:
//   #define WIFI_SSID "my-network"
//   #define WIFI_PASSWORD "my-password"
//   #define BOOKSHELF_SERVER_URL "https://bookshelf.example.com"
#if __has_include("secrets.h")
#include "secrets.h"
#endif

#ifndef WIFI_SSID
#define WIFI_SSID "Wild Wild West"
#endif

#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD "saddleup"
#endif

#ifndef BOOKSHELF_SERVER_URL
#define BOOKSHELF_SERVER_URL "http://192.168.10.23:3465"
#endif

// Connect a normally-open push button between this pin and GND. GPIO 2 is an
// unused RTC-capable pin on the ESP32-S3, so it can wake the chip from deep
// sleep. Override MANUAL_REFRESH_PIN with a build define if your wiring differs.
#ifndef MANUAL_REFRESH_PIN
#define MANUAL_REFRESH_PIN 2
#endif

namespace {

constexpr char HASH_PATH[] = "/recently-read.hash";
constexpr char RAW_IMAGE_PATH[] = "/recently-read.raw";

constexpr size_t HASH_HEX_LENGTH = 64;
constexpr size_t HASH_BUFFER_SIZE = HASH_HEX_LENGTH + 1;
constexpr size_t RAW_IMAGE_BYTES =
    (EPD_10in85g_WIDTH * 2 * EPD_10in85g_HEIGHT) / 4;
constexpr uint32_t RTC_STATE_MAGIC = 0x45424B32;  // "EBK2"
constexpr uint32_t WIFI_CACHE_MAGIC = 0x57494649;  // "WIFI"
constexpr uint32_t WIFI_FAST_TIMEOUT_MS = 1500;
constexpr uint32_t WIFI_TIMEOUT_MS = 20000;
constexpr uint32_t HTTP_CONNECT_TIMEOUT_MS = 20000;
constexpr uint16_t HASH_RESPONSE_TIMEOUT_MS = 30000;
constexpr uint16_t RAW_RESPONSE_TIMEOUT_MS = 60000;
constexpr uint32_t DOWNLOAD_STALL_TIMEOUT_MS = 20000;
constexpr uint32_t MAINTENANCE_HOLD_MS = 3000;
constexpr uint32_t MAINTENANCE_WINDOW_MS = 5UL * 60UL * 1000UL;
constexpr uint32_t BUTTON_RELEASE_TIMEOUT_MS = 5000;
constexpr uint64_t POLL_INTERVAL_SECONDS = 60ULL * 60ULL;
constexpr gpio_num_t MANUAL_REFRESH_GPIO =
    static_cast<gpio_num_t>(MANUAL_REFRESH_PIN);

struct WifiConnectionCache {
  // The last DHCP lease is reused as a static route on deep-sleep wakes. A
  // router-side reservation for this device keeps that address conflict-free.
  uint32_t magic;
  uint32_t localIp;
  uint32_t gateway;
  uint32_t subnet;
  uint32_t dns1;
  uint32_t dns2;
  uint8_t bssid[6];
  uint8_t channel;
};

RTC_DATA_ATTR uint32_t rtcStateMagic = 0;
RTC_DATA_ATTR char lastGridHash[HASH_BUFFER_SIZE] = {};
RTC_DATA_ATTR WifiConnectionCache wifiConnectionCache = {};

String endpointUrl(const char *path) {
  String url(BOOKSHELF_SERVER_URL);
  while (url.endsWith("/")) {
    url.remove(url.length() - 1);
  }
  url += path;
  return url;
}

void initializeRtcState() {
  if (rtcStateMagic == RTC_STATE_MAGIC) {
    return;
  }

  memset(lastGridHash, 0, sizeof(lastGridHash));
  memset(&wifiConnectionCache, 0, sizeof(wifiConnectionCache));
  rtcStateMagic = RTC_STATE_MAGIC;
}

void initializeManualRefreshButton() {
  // ext0 leaves the wake pin configured as RTC IO. Return it to normal GPIO so
  // digitalRead() and the Arduino pull-up work after a button wake.
  rtc_gpio_deinit(MANUAL_REFRESH_GPIO);
  pinMode(MANUAL_REFRESH_PIN, INPUT_PULLUP);

  switch (esp_sleep_get_wakeup_cause()) {
    case ESP_SLEEP_WAKEUP_EXT0:
      Serial.println("Wake reason: manual refresh button");
      break;
    case ESP_SLEEP_WAKEUP_TIMER:
      Serial.println("Wake reason: scheduled refresh timer");
      break;
    default:
      Serial.println("Wake reason: power-on or reset");
      break;
  }
}

bool maintenanceModeRequested() {
  if (digitalRead(MANUAL_REFRESH_PIN) != LOW) {
    return false;
  }

  Serial.println("Keep holding the refresh button to enter USB maintenance mode");
  const uint32_t holdStartedAt = millis();
  while (digitalRead(MANUAL_REFRESH_PIN) == LOW) {
    if (millis() - holdStartedAt >= MAINTENANCE_HOLD_MS) {
      return true;
    }
    delay(10);
  }

  return false;
}

void runUsbMaintenanceWindow() {
  Serial.println(
      "USB maintenance mode active for five minutes; start the firmware upload now");
  Serial.flush();

  const uint32_t maintenanceStartedAt = millis();
  uint32_t nextStatusAt = 60UL * 1000UL;
  while (millis() - maintenanceStartedAt < MAINTENANCE_WINDOW_MS) {
    const uint32_t elapsed = millis() - maintenanceStartedAt;
    if (elapsed >= nextStatusAt) {
      const uint32_t remainingSeconds =
          (MAINTENANCE_WINDOW_MS - elapsed + 999) / 1000;
      Serial.printf("USB maintenance mode: %u seconds remaining\n", remainingSeconds);
      nextStatusAt += 60UL * 1000UL;
    }
    delay(100);
  }

  Serial.println("USB maintenance window ended; resuming the normal refresh check");
}

bool hasUsableWifiCache() {
  if (wifiConnectionCache.magic != WIFI_CACHE_MAGIC ||
      wifiConnectionCache.channel < 1 || wifiConnectionCache.channel > 14 ||
      wifiConnectionCache.localIp == 0 || wifiConnectionCache.gateway == 0 ||
      wifiConnectionCache.subnet == 0) {
    return false;
  }

  bool hasNonzeroBssidByte = false;
  bool hasNonBroadcastBssidByte = false;
  for (const uint8_t byte : wifiConnectionCache.bssid) {
    hasNonzeroBssidByte |= byte != 0;
    hasNonBroadcastBssidByte |= byte != 0xFF;
  }
  return hasNonzeroBssidByte && hasNonBroadcastBssidByte;
}

bool waitForWifiConnection(uint32_t timeoutMs) {
  const uint32_t startedAt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startedAt < timeoutMs) {
    delay(25);
  }
  return WiFi.status() == WL_CONNECTED;
}

void cacheCurrentWifiConnection() {
  WifiConnectionCache updatedCache = {};
  if (WiFi.BSSID(updatedCache.bssid) == nullptr) {
    Serial.println("Could not read the connected AP BSSID; Wi-Fi cache not updated");
    wifiConnectionCache.magic = 0;
    return;
  }

  updatedCache.channel = static_cast<uint8_t>(WiFi.channel());
  updatedCache.localIp = static_cast<uint32_t>(WiFi.localIP());
  updatedCache.gateway = static_cast<uint32_t>(WiFi.gatewayIP());
  updatedCache.subnet = static_cast<uint32_t>(WiFi.subnetMask());
  updatedCache.dns1 = static_cast<uint32_t>(WiFi.dnsIP(0));
  updatedCache.dns2 = static_cast<uint32_t>(WiFi.dnsIP(1));
  updatedCache.magic = WIFI_CACHE_MAGIC;

  wifiConnectionCache = updatedCache;
  Serial.printf(
      "Cached Wi-Fi channel %u and BSSID %02X:%02X:%02X:%02X:%02X:%02X\n",
      wifiConnectionCache.channel,
      wifiConnectionCache.bssid[0],
      wifiConnectionCache.bssid[1],
      wifiConnectionCache.bssid[2],
      wifiConnectionCache.bssid[3],
      wifiConnectionCache.bssid[4],
      wifiConnectionCache.bssid[5]);
}

bool connectToWifi() {
  if (strcmp(WIFI_SSID, "YOUR_WIFI_SSID") == 0) {
    Serial.println("Wi-Fi is not configured; set WIFI_SSID in secrets.h");
    return false;
  }

  const uint32_t wifiStartedAt = millis();
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);

  if (hasUsableWifiCache()) {
    Serial.printf(
        "Trying cached Wi-Fi channel %u and BSSID %02X:%02X:%02X:%02X:%02X:%02X\n",
        wifiConnectionCache.channel,
        wifiConnectionCache.bssid[0],
        wifiConnectionCache.bssid[1],
        wifiConnectionCache.bssid[2],
        wifiConnectionCache.bssid[3],
        wifiConnectionCache.bssid[4],
        wifiConnectionCache.bssid[5]);

    const bool staticIpConfigured = WiFi.config(
        IPAddress(wifiConnectionCache.localIp),
        IPAddress(wifiConnectionCache.gateway),
        IPAddress(wifiConnectionCache.subnet),
        IPAddress(wifiConnectionCache.dns1),
        IPAddress(wifiConnectionCache.dns2));
    if (staticIpConfigured) {
      WiFi.begin(
          WIFI_SSID,
          WIFI_PASSWORD,
          wifiConnectionCache.channel,
          wifiConnectionCache.bssid);
      if (waitForWifiConnection(WIFI_FAST_TIMEOUT_MS)) {
        Serial.printf(
            "Wi-Fi fast path connected in %u ms, IP: %s\n",
            millis() - wifiStartedAt,
            WiFi.localIP().toString().c_str());
        cacheCurrentWifiConnection();
        return true;
      }
      Serial.printf(
          "Wi-Fi fast path timed out after %u ms; retrying with scan and DHCP\n",
          millis() - wifiStartedAt);
    } else {
      Serial.println("Cached static IP configuration failed; retrying with scan and DHCP");
    }

    // The AP or network may have changed. Clear the cached route before falling
    // back to a normal unconstrained join and a fresh DHCP lease.
    wifiConnectionCache.magic = 0;
    WiFi.disconnect(false, false);
    delay(50);
  } else {
    Serial.println("No usable Wi-Fi cache; connecting with scan and DHCP");
  }

  if (!WiFi.config(INADDR_NONE, INADDR_NONE, INADDR_NONE)) {
    Serial.println("Could not enable DHCP");
    return false;
  }

  const uint32_t dhcpStartedAt = millis();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  if (!waitForWifiConnection(WIFI_TIMEOUT_MS)) {
    Serial.printf(
        "Wi-Fi scan/DHCP connection timed out after %u ms (%u ms total)\n",
        millis() - dhcpStartedAt,
        millis() - wifiStartedAt);
    return false;
  }

  Serial.printf(
      "Wi-Fi scan/DHCP connected in %u ms (%u ms total), IP: %s\n",
      millis() - dhcpStartedAt,
      millis() - wifiStartedAt,
      WiFi.localIP().toString().c_str());
  cacheCurrentWifiConnection();
  return true;
}

void configureHttpClient(
    const String &url,
    WiFiClient &plainClient,
    WiFiClientSecure &secureClient,
    WiFiClient *&client) {
  if (url.startsWith("https://")) {
    // The image and hash are public display data. Install a CA certificate here
    // instead if the server needs authenticated TLS.
    secureClient.setInsecure();
    secureClient.setHandshakeTimeout(15);
    client = &secureClient;
  } else {
    client = &plainClient;
  }
}

bool isSha256(const String &value) {
  if (value.length() != HASH_HEX_LENGTH) {
    return false;
  }

  for (size_t index = 0; index < value.length(); index++) {
    const char character = value[index];
    const bool isDigit = character >= '0' && character <= '9';
    const bool isLowerHex = character >= 'a' && character <= 'f';
    const bool isUpperHex = character >= 'A' && character <= 'F';
    if (!isDigit && !isLowerHex && !isUpperHex) {
      return false;
    }
  }

  return true;
}

bool fetchGridHash(char output[HASH_BUFFER_SIZE]) {
  const String url = endpointUrl(HASH_PATH);
  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  WiFiClient *client = nullptr;
  configureHttpClient(url, plainClient, secureClient, client);

  HTTPClient http;
  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(HASH_RESPONSE_TIMEOUT_MS);
  if (!http.begin(*client, url)) {
    Serial.println("Could not initialize the hash request");
    return false;
  }

  const int status = http.GET();
  if (status != HTTP_CODE_OK) {
    Serial.printf("Hash request failed with HTTP status %d\n", status);
    http.end();
    return false;
  }

  String hash = http.getString();
  http.end();
  hash.trim();
  hash.toLowerCase();
  if (!isSha256(hash)) {
    Serial.printf("Hash endpoint returned an invalid SHA-256 value (%u bytes)\n", hash.length());
    return false;
  }

  hash.toCharArray(output, HASH_BUFFER_SIZE);
  return true;
}

bool downloadRawImage(uint8_t *image, size_t imageSize) {
  const String url = endpointUrl(RAW_IMAGE_PATH);
  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  WiFiClient *client = nullptr;
  configureHttpClient(url, plainClient, secureClient, client);

  HTTPClient http;
  http.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
  http.setTimeout(RAW_RESPONSE_TIMEOUT_MS);
  if (!http.begin(*client, url)) {
    Serial.println("Could not initialize the raw image request");
    return false;
  }

  const int status = http.GET();
  if (status != HTTP_CODE_OK) {
    Serial.printf("Raw image request failed with HTTP status %d\n", status);
    http.end();
    return false;
  }

  const int contentLength = http.getSize();
  if (contentLength != static_cast<int>(imageSize)) {
    Serial.printf(
        "Raw image has the wrong size: expected %u bytes, got %d\n",
        imageSize,
        contentLength);
    http.end();
    return false;
  }

  WiFiClient *stream = http.getStreamPtr();
  size_t received = 0;
  uint32_t lastProgressAt = millis();
  while (received < imageSize) {
    const int available = stream->available();
    if (available > 0) {
      const size_t remaining = imageSize - received;
      const size_t requested = min(remaining, static_cast<size_t>(available));
      const int bytesRead = stream->read(image + received, requested);
      if (bytesRead > 0) {
        received += static_cast<size_t>(bytesRead);
        lastProgressAt = millis();
        continue;
      }
    }

    if (!stream->connected() || millis() - lastProgressAt >= DOWNLOAD_STALL_TIMEOUT_MS) {
      break;
    }
    delay(5);
  }
  http.end();

  if (received != imageSize) {
    Serial.printf("Raw image download stopped at %u of %u bytes\n", received, imageSize);
    return false;
  }

  Serial.printf("Downloaded %u-byte raw image\n", received);
  return true;
}

void stopWifi() {
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
}

bool renderImage(const uint8_t *image) {
  Serial.println("Refreshing e-ink display");
  if (DEV_Module_Init() != 0) {
    Serial.println("E-ink module initialization failed");
    return false;
  }

  EPD_10in85g_Init_Fast();
  EPD_10in85g_Display(image);
  delay(1500);
  EPD_10in85g_Sleep();
  DEV_Module_Exit();
  Serial.println("E-ink refresh complete");
  return true;
}

bool enableManualRefreshWakeup() {
  // ext0 is level-triggered. Let a normal button press finish before sleeping,
  // otherwise the still-low pin would wake the chip immediately in a loop.
  const uint32_t releaseStartedAt = millis();
  while (digitalRead(MANUAL_REFRESH_PIN) == LOW &&
         millis() - releaseStartedAt < BUTTON_RELEASE_TIMEOUT_MS) {
    delay(10);
  }

  if (digitalRead(MANUAL_REFRESH_PIN) == LOW) {
    Serial.println(
        "Manual refresh button is still held low; disabling button wake for this sleep");
    return false;
  }

  rtc_gpio_init(MANUAL_REFRESH_GPIO);
  rtc_gpio_set_direction(MANUAL_REFRESH_GPIO, RTC_GPIO_MODE_INPUT_ONLY);
  rtc_gpio_pullup_en(MANUAL_REFRESH_GPIO);
  rtc_gpio_pulldown_dis(MANUAL_REFRESH_GPIO);

  const esp_err_t result = esp_sleep_enable_ext0_wakeup(MANUAL_REFRESH_GPIO, 0);
  if (result != ESP_OK) {
    Serial.printf("Could not enable manual refresh wakeup: %d\n", result);
    rtc_gpio_deinit(MANUAL_REFRESH_GPIO);
    return false;
  }

  Serial.printf("Manual refresh wake enabled on GPIO %d\n", MANUAL_REFRESH_PIN);
  return true;
}

[[noreturn]] void sleepUntilNextRefresh() {
  Serial.printf(
      "Awake for %u ms; deep sleeping for %llu seconds until the next hourly poll\n",
      millis(),
      POLL_INTERVAL_SECONDS);
  esp_sleep_enable_timer_wakeup(POLL_INTERVAL_SECONDS * 1000000ULL);
  enableManualRefreshWakeup();
  Serial.flush();
  esp_deep_sleep_start();
  while (true) {
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(250);
  initializeRtcState();
  initializeManualRefreshButton();
  if (maintenanceModeRequested()) {
    runUsbMaintenanceWindow();
  }

  if (!connectToWifi()) {
    stopWifi();
    sleepUntilNextRefresh();
  }

  char currentHash[HASH_BUFFER_SIZE] = {};
  if (!fetchGridHash(currentHash)) {
    stopWifi();
    sleepUntilNextRefresh();
  }

  if (strcmp(currentHash, lastGridHash) == 0) {
    Serial.println("Bookshelf selection is unchanged; skipping e-ink refresh");
    stopWifi();
    sleepUntilNextRefresh();
  }

  uint8_t *image = static_cast<uint8_t *>(ps_malloc(RAW_IMAGE_BYTES));
  if (image == nullptr) {
    Serial.printf("Could not allocate %u bytes of PSRAM for the image\n", RAW_IMAGE_BYTES);
    stopWifi();
    sleepUntilNextRefresh();
  }

  if (!downloadRawImage(image, RAW_IMAGE_BYTES)) {
    free(image);
    stopWifi();
    sleepUntilNextRefresh();
  }

  stopWifi();
  if (renderImage(image)) {
    memcpy(lastGridHash, currentHash, sizeof(lastGridHash));
  }
  free(image);

  sleepUntilNextRefresh();
}

void loop() {
  // setup() always enters deep sleep.
}

// Arduino only compiles source files in the sketch root. Include the two vendor
// implementation files here so this sketch can keep using the supplied driver
// from its ESP32-S3 subdirectory without copying it.
#include "../ESP32-S3/DEV_Config.cpp"
#include "../ESP32-S3/EPD_10in85g.cpp"
