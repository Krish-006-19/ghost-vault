package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"
)

const defaultControlURL = "http://127.0.0.1:6061"

var virtualInterfaceName = regexp.MustCompile(`(?i)(^lo$|docker|veth|virbr|bridge|vmnet|virtualbox|vbox|wsl|hyper-v|tailscale|zerotier|wireguard|(^|[^a-z])(tun|tap|utun)[0-9]*|vpn)`)

type addressCandidate struct {
	ip      net.IP
	name    string
	isRoute bool
}

func isPrivateIPv4(ip net.IP) bool {
	ip = ip.To4()
	if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	return ip[0] == 10 ||
		(ip[0] == 172 && ip[1] >= 16 && ip[1] <= 31) ||
		(ip[0] == 192 && ip[1] == 168)
}

func routeIPv4() net.IP {
	// UDP Dial selects the OS route/source address; it sends no packet.
	conn, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return nil
	}
	defer conn.Close()
	local, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok || !isPrivateIPv4(local.IP) {
		return nil
	}
	return local.IP.To4()
}

func discoverLANIPv4() (string, error) {
	routeIP := routeIPv4()
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", fmt.Errorf("list network interfaces: %w", err)
	}

	var candidates []addressCandidate
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 || virtualInterfaceName.MatchString(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if !isPrivateIPv4(ip) {
				continue
			}
			ip = ip.To4()
			candidates = append(candidates, addressCandidate{
				ip: ip, name: iface.Name, isRoute: routeIP != nil && routeIP.Equal(ip),
			})
		}
	}
	if len(candidates) == 0 {
		return "", fmt.Errorf("no private IPv4 address found on an active non-virtual network interface")
	}

	priority := func(ip net.IP) int {
		if ip[0] == 192 && ip[1] == 168 { return 0 }
		if ip[0] == 10 { return 1 }
		return 2
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].isRoute != candidates[j].isRoute { return candidates[i].isRoute }
		if priority(candidates[i].ip) != priority(candidates[j].ip) {
			return priority(candidates[i].ip) < priority(candidates[j].ip)
		}
		return strings.ToLower(candidates[i].name) < strings.ToLower(candidates[j].name)
	})
	return candidates[0].ip.String(), nil
}

func publishAddress(client *http.Client, controlURL, address string) error {
	payload, _ := json.Marshal(map[string]string{"address": address})
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(controlURL, "/")+"/api/control/network-address", bytes.NewReader(payload))
	if err != nil { return err }
	req.Host = "localhost:6061"
	req.Header.Set("Content-Type", "application/json")

	response, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("cannot reach the local Ghost Vault controller at %s: %w", controlURL, err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("controller rejected the host address (HTTP %d)", response.StatusCode)
	}
	return nil
}

func main() {
	controlURL := flag.String("control", defaultControlURL, "local Ghost Vault control-panel URL")
	interval := flag.Duration("interval", 30*time.Second, "how often to re-check the host network address")
	once := flag.Bool("once", false, "detect and publish the address once, then exit")
	flag.Parse()
	if *interval < 5*time.Second { log.Fatal("--interval must be at least 5s") }

	client := &http.Client{Timeout: 4 * time.Second}
	lastAddress := ""
	hasPublished := false
	log.Println("Ghost Vault LAN helper started. It updates the LAN address through localhost; it does not proxy Vault traffic or modify firewall rules.")
	for {
		address, err := discoverLANIPv4()
		if err != nil {
			log.Printf("LAN address not available: %v", err)
			if !hasPublished || lastAddress != "" {
				if clearErr := publishAddress(client, *controlURL, ""); clearErr != nil {
					log.Printf("could not clear stale LAN address: %v", clearErr)
				} else {
					lastAddress = ""
					hasPublished = true
					log.Printf("Cleared host LAN address; no usable LAN interface is active.")
				}
			}
		} else if !hasPublished || address != lastAddress {
			if err := publishAddress(client, *controlURL, address); err != nil {
				log.Printf("%v", err)
			} else {
				lastAddress = address
				hasPublished = true
				log.Printf("Host LAN address registered: %s", address)
			}
		}
		if *once {
			if lastAddress == "" { os.Exit(1) }
			return
		}
		time.Sleep(*interval)
	}
}
