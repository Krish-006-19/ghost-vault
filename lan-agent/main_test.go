package main

import (
	"net"
	"testing"
)

func TestIsPrivateIPv4(t *testing.T) {
	tests := []struct { name, ip string; want bool }{
		{"home 192.168", "192.168.1.25", true},
		{"private 10", "10.12.0.8", true},
		{"private 172", "172.20.4.3", true},
		{"public", "8.8.8.8", false},
		{"link local", "169.254.1.2", false},
		{"loopback", "127.0.0.1", false},
		{"multicast", "224.0.0.1", false},
		{"ipv6", "fe80::1", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := isPrivateIPv4(net.ParseIP(test.ip)); got != test.want {
				t.Fatalf("isPrivateIPv4(%q) = %v, want %v", test.ip, got, test.want)
			}
		})
	}
}

func TestVirtualInterfaceName(t *testing.T) {
	for _, name := range []string{"docker0", "veth9c1", "utun3", "tailscale0", "wlan0", "Wi-Fi"} {
		got := virtualInterfaceName.MatchString(name)
		want := name != "wlan0" && name != "Wi-Fi"
		if got != want { t.Errorf("virtualInterfaceName.MatchString(%q) = %v, want %v", name, got, want) }
	}
}

func TestSelectLANIPv4PrefersCurrentRouteOverOldSubnet(t *testing.T) {
	candidates := []addressCandidate{
		{ip: net.ParseIP("192.168.1.4").To4(), name: "Wi-Fi", isRoute: false},
		{ip: net.ParseIP("192.168.1.9").To4(), name: "Wi-Fi", isRoute: true},
	}
	if got := selectLANIPv4(candidates); got != "192.168.1.9" {
		t.Fatalf("selectLANIPv4() = %q, want current route address 192.168.1.9", got)
	}
}

func TestSelectLANIPv4PrefersRouteEvenWhenSubnetPriorityDiffers(t *testing.T) {
	candidates := []addressCandidate{
		{ip: net.ParseIP("192.168.1.4").To4(), name: "Wi-Fi", isRoute: false},
		{ip: net.ParseIP("10.20.0.9").To4(), name: "Ethernet", isRoute: true},
	}
	if got := selectLANIPv4(candidates); got != "10.20.0.9" {
		t.Fatalf("selectLANIPv4() = %q, want route-selected address 10.20.0.9", got)
	}
}

func TestSelectLANIPv4NoCandidates(t *testing.T) {
	if got := selectLANIPv4(nil); got != "" {
		t.Fatalf("selectLANIPv4(nil) = %q, want empty string", got)
	}
}
