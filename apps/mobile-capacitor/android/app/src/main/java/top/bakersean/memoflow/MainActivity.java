package top.bakersean.memoflow;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MobileLanPlugin.class);
        registerPlugin(MobileT3SocketPlugin.class);
        registerPlugin(MobileT3WebViewPlugin.class);
        registerPlugin(MobileNotificationPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
