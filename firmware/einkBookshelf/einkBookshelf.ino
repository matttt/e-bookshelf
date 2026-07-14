#include <Arduino.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_sleep.h>
#include <time.h>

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
#define BOOKSHELF_SERVER_URL "http://192.168.10.123:3000"
#endif

namespace {

constexpr char HASH_PATH[] = "/recently-read.hash";
constexpr char RAW_IMAGE_PATH[] = "/recently-read.raw";
constexpr char PACIFIC_TZ[] = "PST8PDT,M3.2.0/2,M11.1.0/2";
constexpr char PRIMARY_NTP_SERVER[] = "pool.ntp.org";
constexpr char SECONDARY_NTP_SERVER[] = "time.nist.gov";

constexpr size_t HASH_HEX_LENGTH = 64;
constexpr size_t HASH_BUFFER_SIZE = HASH_HEX_LENGTH + 1;
constexpr size_t RAW_IMAGE_BYTES =
    (EPD_10in85g_WIDTH * 2 * EPD_10in85g_HEIGHT) / 4;
constexpr uint32_t RTC_STATE_MAGIC = 0x45424B31;  // "EBK1"
constexpr uint32_t WIFI_TIMEOUT_MS = 20000;
constexpr uint32_t HTTP_TIMEOUT_MS = 20000;
constexpr uint32_t DOWNLOAD_STALL_TIMEOUT_MS = 20000;
constexpr uint32_t NTP_TIMEOUT_MS = 15000;
constexpr uint64_t THREE_DAYS_SECONDS = 3ULL * 24ULL * 60ULL * 60ULL;
constexpr int REFRESH_HOUR = 18;

RTC_DATA_ATTR uint32_t rtcStateMagic = 0;
RTC_DATA_ATTR char lastGridHash[HASH_BUFFER_SIZE] = {};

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
  rtcStateMagic = RTC_STATE_MAGIC;
}

bool connectToWifi() {
  if (strcmp(WIFI_SSID, "YOUR_WIFI_SSID") == 0) {
    Serial.println("Wi-Fi is not configured; set WIFI_SSID in secrets.h");
    return false;
  }

  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  Serial.printf("Connecting to Wi-Fi %s", WIFI_SSID);
  const uint32_t startedAt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startedAt < WIFI_TIMEOUT_MS) {
    delay(250);
    Serial.print('.');
  }
  Serial.println();

  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi connection timed out");
    return false;
  }

  Serial.print("Wi-Fi connected, IP: ");
  Serial.println(WiFi.localIP());
  return true;
}

bool syncPacificTime() {
  configTzTime(PACIFIC_TZ, PRIMARY_NTP_SERVER, SECONDARY_NTP_SERVER);

  struct tm localTime = {};
  if (!getLocalTime(&localTime, NTP_TIMEOUT_MS)) {
    Serial.println("NTP sync timed out; using a relative three-day sleep");
    return false;
  }

  char formattedTime[40] = {};
  strftime(formattedTime, sizeof(formattedTime), "%Y-%m-%d %H:%M:%S %Z", &localTime);
  Serial.printf("NTP time: %s\n", formattedTime);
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
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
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
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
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

uint64_t secondsUntilNextRefresh(bool clockIsSynced) {
  if (!clockIsSynced) {
    return THREE_DAYS_SECONDS;
  }

  const time_t now = time(nullptr);
  struct tm nextRefresh = {};
  localtime_r(&now, &nextRefresh);
  nextRefresh.tm_mday += 3;
  nextRefresh.tm_hour = REFRESH_HOUR;
  nextRefresh.tm_min = 0;
  nextRefresh.tm_sec = 0;
  nextRefresh.tm_isdst = -1;

  const time_t nextRefreshEpoch = mktime(&nextRefresh);
  if (nextRefreshEpoch <= now) {
    return THREE_DAYS_SECONDS;
  }

  char formattedTime[40] = {};
  strftime(formattedTime, sizeof(formattedTime), "%Y-%m-%d %H:%M:%S %Z", &nextRefresh);
  Serial.printf("Next check: %s\n", formattedTime);
  return static_cast<uint64_t>(nextRefreshEpoch - now);
}

[[noreturn]] void sleepUntilNextRefresh(bool clockIsSynced) {
  const uint64_t sleepSeconds = secondsUntilNextRefresh(clockIsSynced);
  Serial.printf("Deep sleeping for %llu seconds\n", sleepSeconds);
  Serial.flush();
  esp_sleep_enable_timer_wakeup(sleepSeconds * 1000000ULL);
  esp_deep_sleep_start();
  while (true) {
  }
}

}  // namespace

void setup() {
  Serial.begin(115200);
  delay(250);
  initializeRtcState();

  bool clockIsSynced = false;
  if (!connectToWifi()) {
    stopWifi();
    sleepUntilNextRefresh(false);
  }

  clockIsSynced = syncPacificTime();

  char currentHash[HASH_BUFFER_SIZE] = {};
  if (!fetchGridHash(currentHash)) {
    stopWifi();
    sleepUntilNextRefresh(clockIsSynced);
  }

  if (strcmp(currentHash, lastGridHash) == 0) {
    Serial.println("Recently-read grid is unchanged; skipping e-ink refresh");
    stopWifi();
    sleepUntilNextRefresh(clockIsSynced);
  }

  uint8_t *image = static_cast<uint8_t *>(ps_malloc(RAW_IMAGE_BYTES));
  if (image == nullptr) {
    Serial.printf("Could not allocate %u bytes of PSRAM for the image\n", RAW_IMAGE_BYTES);
    stopWifi();
    sleepUntilNextRefresh(clockIsSynced);
  }

  if (!downloadRawImage(image, RAW_IMAGE_BYTES)) {
    free(image);
    stopWifi();
    sleepUntilNextRefresh(clockIsSynced);
  }

  stopWifi();
  if (renderImage(image)) {
    memcpy(lastGridHash, currentHash, sizeof(lastGridHash));
  }
  free(image);

  sleepUntilNextRefresh(clockIsSynced);
}

void loop() {
  // setup() always enters deep sleep.
}

// Arduino only compiles source files in the sketch root. Include the two vendor
// implementation files here so this sketch can keep using the supplied driver
// from its ESP32-S3 subdirectory without copying it.
#include "../ESP32-S3/DEV_Config.cpp"
#include "../ESP32-S3/EPD_10in85g.cpp"
