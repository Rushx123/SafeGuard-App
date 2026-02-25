import { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.safeguard.parentalcontrol',
  appName: 'SafeGuard',
  webDir: 'dist',
  server: {
    androidScheme: 'https'
  }
};

export default config;
